import { describe, expect, it } from 'vitest';
import {
  buildDemoSpecs,
  circleGeometry,
  COURSE_DRAFT_SYMBOL_IDS,
  ellipseGeom,
  filterObjectsForBaseMap,
  getToolHint,
  isCourseDraftSymbol,
  isEventSym,
  kindLabel,
  polyGeom,
  rectGeom,
  smoothGeom,
  SYMBOL_GROUPS,
  SYMBOLS,
  symbolIconHTML,
} from '../../../src/web/map-studio/symbols';

describe('map-studio symbols catalog', () => {
  it('lists 24 ISSprOM symbols across four groups without duplicates', () => {
    const grouped = SYMBOL_GROUPS.flatMap((group) => group.symbols);
    expect(Object.keys(SYMBOLS)).toHaveLength(24);
    expect(grouped).toHaveLength(24);
    expect(new Set(grouped).size).toBe(24);
    for (const id of grouped) {
      const sym = SYMBOLS[id];
      expect(sym, `missing symbol ${id}`).toBeDefined();
      expect(sym.code).toBe(id);
      expect(sym.group).toBeTruthy();
      expect(sym.desc.length).toBeGreaterThan(0);
    }
  });

  it('keeps course purple symbols on top and labels their kind', () => {
    const start = SYMBOLS['701'];
    const control = SYMBOLS['702'];
    expect(isEventSym(start)).toBe(true);
    expect(kindLabel(start)).toBe('赛事·点');
    expect(kindLabel(control)).toBe('赛事·点');
    expect(kindLabel(SYMBOLS['521'])).toBe('面');
    expect(kindLabel(SYMBOLS['505'])).toBe('线');
    expect(kindLabel(SYMBOLS['418'])).toBe('点');
    expect(start.layer).toBe('event');
  });

  it('renders inline SVG icons for area, line and point symbols', () => {
    expect(symbolIconHTML(SYMBOLS['521'])).toContain('<rect');
    expect(symbolIconHTML(SYMBOLS['403'])).toContain('ip-403');
    expect(symbolIconHTML(SYMBOLS['505'])).toContain('stroke-dasharray');
    expect(symbolIconHTML(SYMBOLS['702'])).toContain('<text');
    expect(symbolIconHTML(SYMBOLS['418'])).toContain('<circle');
  });

  it('provides right-click / Esc aware hints for point and path tools', () => {
    expect(getToolHint('select', true, SYMBOLS['702'])).toContain('单击画布放置');
    expect(getToolHint('pen', false, SYMBOLS['505'])).toContain('右键');
    expect(getToolHint('circle', false, SYMBOLS['505'])).toContain('恢复选择鼠标');
    expect(getToolHint('ortho', false, SYMBOLS['521'])).toContain('自动闭合垂直角');
  });
});

describe('course draft stripping for base map', () => {
  it('marks only 701/702/706/704 as temporary course draft', () => {
    expect([...COURSE_DRAFT_SYMBOL_IDS]).toEqual(['701', '702', '706', '704']);
    expect(isCourseDraftSymbol('701')).toBe(true);
    expect(isCourseDraftSymbol('702')).toBe(true);
    expect(isCourseDraftSymbol('706')).toBe(true);
    expect(isCourseDraftSymbol('704')).toBe(true);
    for (const keep of ['709', '708', '521', '401', '418', '101']) {
      expect(isCourseDraftSymbol(keep)).toBe(false);
    }
  });

  it('filters course draft objects while preserving map features and order', () => {
    const objects = [
      { id: 1, symbolId: '521' },
      { id: 2, symbolId: '701' },
      { id: 3, symbolId: '704' },
      { id: 4, symbolId: '709' },
      { id: 5, symbolId: '702' },
      { id: 6, symbolId: '706' },
      { id: 7, symbolId: '418' },
    ];
    expect(filterObjectsForBaseMap(objects).map((o) => o.id)).toEqual([1, 4, 7]);
  });
});

describe('geometry builders', () => {
  it('builds closed rectangle and polyline geometry', () => {
    const rect = rectGeom(10, 20, 30, 40);
    expect(rect.closed).toBe(true);
    expect(rect.segments.map((s) => s.p)).toEqual([
      [10, 20],
      [40, 20],
      [40, 60],
      [10, 60],
    ]);
    const line = polyGeom(
      [
        [0, 0],
        [5, 5],
      ],
      false,
    );
    expect(line.closed).toBe(false);
    expect(line.segments).toHaveLength(2);
  });

  it('builds smooth cubic handles and four-segment ellipses / circles', () => {
    const curve = smoothGeom([
      { x: 0, y: 0, ho: [4, 2] },
      { x: 20, y: 10, hi: [-3, -1] },
    ]);
    expect(curve.closed).toBe(false);
    expect(curve.segments[0].ho).toEqual([4, 2]);
    expect(curve.segments[1].hi).toEqual([-3, -1]);

    const ellipse = ellipseGeom(50, 60, 30, 10);
    expect(ellipse.closed).toBe(true);
    expect(ellipse.segments).toHaveLength(4);
    const circle = circleGeometry({ x: 10, y: 10 }, 5);
    expect(circle.segments).toHaveLength(4);
    expect(circle.segments[0].p).toEqual([15, 10]);
  });

  it('demo campus contains map features and temporary purple course draft', () => {
    const specs = buildDemoSpecs();
    const symbolIds = new Set(specs.map((s) => s.symbolId));
    expect(symbolIds.has('521')).toBe(true);
    expect(symbolIds.has('301')).toBe(true);
    expect(symbolIds.has('701')).toBe(true);
    expect(symbolIds.has('702')).toBe(true);
    expect(symbolIds.has('706')).toBe(true);
    expect(symbolIds.has('704')).toBe(true);
    expect(specs.some((s) => s.symbolId === '521' && s.kind === 'area' && s.geometry.compound)).toBe(
      true,
    );
    // 保存赛场底图时紫色 701/702/706/704 会被全部剥离，但仍有大量地图对象保留
    const kept = filterObjectsForBaseMap(specs);
    expect(kept.length).toBeGreaterThan(10);
    expect(kept.some((s) => ['701', '702', '706', '704'].includes(s.symbolId))).toBe(false);
  });
});
