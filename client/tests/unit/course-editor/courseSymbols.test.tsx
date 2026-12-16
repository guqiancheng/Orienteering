import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { CourseEditor } from '../../../src/web/course-editor/CourseEditor';
import { COURSE_PURPLE, CoursePointSymbol } from '../../../src/web/course-editor/CourseMap';

const CSS = readFileSync(
  new URL('../../../src/web/course-editor/course-map.css', import.meta.url),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '');

function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = CSS.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  expect(match, `missing CSS rule ${selector}`).not.toBeNull();
  return match![1];
}

function renderSymbol(
  kind: 'START' | 'CONTROL' | 'FINISH',
  controlNumber?: number,
  selected?: boolean,
): string {
  return renderToStaticMarkup(
    <CoursePointSymbol kind={kind} controlNumber={controlNumber} selected={selected} />,
  );
}

function circleRadii(html: string): string[] {
  return [...html.matchAll(/<circle\b[^>]*\br="([^"]+)"/g)].map((match) => match[1]);
}

describe('CoursePointSymbol geometry matches MapStudio', () => {
  it('draws the start as an upward hollow triangle with circumradius 6.8 and no label', () => {
    const html = renderSymbol('START');

    expect(html).toContain('viewBox="0 0 32 32"');
    expect(html).toContain('fill="none"');
    expect(html).toContain('stroke-width="2.1"');
    expect(html).toContain('stroke-linejoin="round"');
    expect(html).not.toContain('oe-marker__label');
    expect(html).not.toContain('<circle');

    const d = html.match(/<path d="([^"]+)"/)?.[1];
    expect(d).toBeTruthy();
    const numbers = d!.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
    const vertices: Array<[number, number]> = [
      [numbers[0], numbers[1]],
      [numbers[2], numbers[3]],
      [numbers[4], numbers[5]],
    ];
    for (const [x, y] of vertices) {
      expect(Math.hypot(x - 16, y - 16)).toBeCloseTo(6.8, 1);
    }
    // Apex above the centre, base below it: the triangle points up.
    expect(vertices[0][1]).toBeLessThan(16);
    expect(vertices[1][1]).toBeGreaterThan(16);
    expect(vertices[2][1]).toBeGreaterThan(16);
  });

  it('draws a control as one radius-9 ring with an outside Arial bold number', () => {
    const html = renderSymbol('CONTROL', 7);

    expect(circleRadii(html)).toEqual(['9']);
    expect(html).toContain('stroke-width="2.1"');
    expect(html).toMatch(/class="oe-marker__label">7<\/span>/);
    expect(html).toContain('oe-marker--control');
  });

  it('draws a finish as concentric radius-9 and radius-5.6 rings without a label', () => {
    const html = renderSymbol('FINISH');

    expect(circleRadii(html)).toEqual(['9', '5.6']);
    expect(html).toContain('stroke-width="2.1"');
    expect(html).not.toContain('oe-marker__label');
  });
});

describe('course symbol styling and colors', () => {
  it('uses ISSprOM purple for markers, labels and route legs', () => {
    expect(COURSE_PURPLE).toBe('#a626aa');
    expect(ruleBody('.oe-marker')).toContain('color: #a626aa');
    expect(ruleBody('.oe-marker__label')).toContain('color: #a626aa');
    expect(CSS).not.toContain('#a626a4');
  });

  it('renders the control label outside the ring with Arial 700 and no chip or shadow', () => {
    const label = ruleBody('.oe-marker__label');
    expect(label).toContain('left: 22.8px');
    expect(label).toContain('font: 700 11px/1 Arial');
    expect(label).not.toContain('background');
    expect(label).not.toContain('box-shadow');
    expect(label).not.toContain('#ffffff');
  });

  it('keeps the 32px marker box aligned with the SVG viewBox and selected highlight', () => {
    const marker = ruleBody('.oe-marker');
    expect(marker).toContain('width: 32px');
    expect(marker).toContain('height: 32px');
    const selected = ruleBody('.oe-marker--selected .oe-marker__shape');
    expect(selected).toContain('#ad5b00');
    expect(selected).toContain('drop-shadow');
    expect(selected).not.toContain('outline');
    expect(CSS).not.toContain('outline-offset: -4px');
  });

  it('keeps a selected control as one ring and only the finish as two rings', () => {
    const selectedControl = renderSymbol('CONTROL', 7, true);
    expect(selectedControl).toContain('oe-marker--selected');
    expect(circleRadii(selectedControl)).toEqual(['9']);
    expect(renderToStaticMarkup(<CoursePointSymbol kind="CONTROL" controlNumber={7} />)).not.toContain(
      'oe-marker--selected',
    );
    expect(circleRadii(renderSymbol('FINISH', undefined, true))).toEqual(['9', '5.6']);
  });

  it('reuses CoursePointSymbol in the editor legend and point list', () => {
    const html = renderToStaticMarkup(
      <CourseEditor
        initialCourse={{
          start: { lng: 116.397428, lat: 39.90923 },
          controls: [{ lng: 116.3981, lat: 39.9095, code: 'A3' }],
          finish: { lng: 116.399, lat: 39.9098 },
        }}
      />,
    );

    // Three legend items plus start/control/finish rows in the point list.
    expect(html.match(/oe-list-symbol/g)).toHaveLength(6);
    expect(html.match(/oe-marker__label/g)).toHaveLength(2);
    expect(html).toContain('起点（无序号）');
    expect(html).toContain('打卡点（圈外序号）');
  });
});
