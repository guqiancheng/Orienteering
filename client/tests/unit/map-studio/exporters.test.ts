import { describe, expect, it } from 'vitest';
import {
  buildOmapXml,
  filterCourseDraftObjects,
  fitPngDimensions,
  hexToRgb01,
  omapSymbolId,
  samplePathPoints,
  timestampForFile,
  xmlEsc,
} from '../../../src/web/map-studio/exporters';
import {
  polyGeom,
  rectGeom,
  smoothGeom,
  type SceneObjectSnapshot,
} from '../../../src/web/map-studio/symbols';

function roundTrip(xml: string): Document {
  const parser = new DOMParser();
  return parser.parseFromString(xml, 'application/xml');
}

describe('exporters: OMAP XML builder', () => {
  it('exports all 24 symbols, colors and scaled point / line / area objects', () => {
    const objects: SceneObjectSnapshot[] = [
      { id: 1, symbolId: '521', kind: 'area', geometry: rectGeom(10, 20, 4, 2) },
      { id: 2, symbolId: '505', kind: 'line', geometry: polyGeom([[0, 0], [4, 0]], false) },
      { id: 3, symbolId: '702', kind: 'point', x: 3.5, y: 4.25, number: '1' },
    ];
    const xml = buildOmapXml(objects, 4000);

    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
    expect(xml).toContain('scale 1:4000');
    expect(xml).toContain('<symbols count="24" id="ISSprOM 2019-2">');
    expect(xml).toContain('<colors count="14">');
    // 3 个对象：点 1 + 线 1 + 面 1，面含 pattern
    expect(xml).toContain('<objects count="3">');
    expect(xml).toContain('<object type="0" symbol="702">');
    expect(xml).toContain('<object type="1" symbol="521">');
    expect(xml).toContain('<object type="1" symbol="505">');
    // 250 units / mm 比例：坐标按 250 放大
    expect(xml).toContain('<coord x="875" y="1063"/>');
    expect(xml).toContain('<pattern rotation="0">');

    // 无 DOMParser 的 Node 环境跳过 XML 解析校验；浏览器环境可解析
    if (typeof DOMParser !== 'undefined') {
      const doc = roundTrip(xml);
      expect(doc.getElementsByTagName('parsererror')).toHaveLength(0);
      expect(doc.documentElement.tagName).toBe('map');
    }
  });

  it('marks the closing coordinate of closed paths with flags 18', () => {
    const xml = buildOmapXml(
      [{ id: 1, symbolId: '521', kind: 'area', geometry: polyGeom([[0, 0], [2, 0], [2, 2]]) }],
      5000,
    );
    // 闭合路径的收尾坐标带 flags="18"，且只应出现一次（pattern 的 <coord> 不带 flags）
    const closing = [...xml.matchAll(/<coord [^>]*flags="18"[^>]*\/>/g)];
    expect(closing).toHaveLength(1);
  });

  it('filters out temporary purple course draft before base-map export', () => {
    const objects: SceneObjectSnapshot[] = [
      { id: 1, symbolId: '701', kind: 'point', x: 1, y: 2 },
      { id: 2, symbolId: '702', kind: 'point', x: 1, y: 2, number: '1' },
      { id: 3, symbolId: '706', kind: 'point', x: 1, y: 2 },
      { id: 4, symbolId: '704', kind: 'line', geometry: polyGeom([[0, 0], [1, 1]], false) },
      { id: 5, symbolId: '709', kind: 'area', geometry: rectGeom(0, 0, 2, 2) },
      { id: 6, symbolId: '521', kind: 'area', geometry: rectGeom(2, 2, 4, 4) },
    ];
    const filtered = filterCourseDraftObjects(objects);
    expect(filtered.map((o) => o.id)).toEqual([5, 6]);
  });

  it('escapes XML and converts hex colors to rgb 0..1', () => {
    expect(xmlEsc('A & "B" <C>')).toBe('A &amp; &quot;B&quot; &lt;C&gt;');
    expect(hexToRgb01('#ff8000')).toEqual([1, 128 / 255, 0]);
    expect(hexToRgb01('bad')).toEqual([0, 0, 0]);
    expect(omapSymbolId({ code: '521.1' } as never)).toBe('5211');
    expect(timestampForFile(new Date(2026, 0, 2, 3, 4, 5))).toBe('20260102-030405');
  });
});

describe('exporters: PNG pixel budget', () => {
  it('keeps normal 3x campus export dimensions untouched', () => {
    // 330x230 世界单位 + 6 单位留边 × 3x(12px/单位)
    const dims = fitPngDimensions(342 * 12, 242 * 12, { maxPixels: 20_000_000 });
    expect(dims).toEqual({ width: 4104, height: 2904 });
  });

  it('caps side length at 9000 and respects base-map pixel limit', () => {
    // A4 级地图 3x 会超过 9000 边长与后端 24MP 像素限制：先压到 9000 边长，再压到 ≤2000 万像素
    const dims = fitPngDimensions(14400, 10320, { maxPixels: 20_000_000 });
    expect(Math.max(dims.width, dims.height)).toBeLessThanOrEqual(9000);
    expect(dims.width * dims.height).toBeLessThanOrEqual(20_000_000);
    expect(dims.width).toBeGreaterThan(5000);
    expect(dims.height).toBeGreaterThan(3500);
    // 宽高比保持不变（±1px 取整误差）
    const ratio = dims.width / dims.height;
    expect(Math.abs(ratio - 14400 / 10320)).toBeLessThan(0.01);
  });
});

describe('exporters: path sampling', () => {
  it('keeps linear segments as corners and closes the loop', () => {
    const pts = samplePathPoints(rectGeom(0, 0, 10, 10));
    expect(pts[0]).toEqual({ x: 0, y: 0 });
    expect(pts[pts.length - 1]).toEqual({ x: 0, y: 0 });
    expect(pts.length).toBeGreaterThanOrEqual(5);
  });

  it('samples cubic curves into more than two points', () => {
    const curve = smoothGeom(
      [
        { x: 0, y: 0, ho: [10, 20] },
        { x: 30, y: 0, hi: [-10, 20] },
      ],
      false,
    );
    const pts = samplePathPoints(curve);
    expect(pts.length).toBeGreaterThan(5);
    expect(pts[0]).toEqual({ x: 0, y: 0 });
    const last = pts[pts.length - 1];
    expect(last.x).toBeCloseTo(30, 4);
    expect(last.y).toBeCloseTo(0, 4);
  });

  it('handles compound paths as independent geometries', () => {
    const outer = [[0, 0], [10, 0], [10, 10], [0, 10]] as [number, number][];
    const inner = [[3, 3], [7, 3], [7, 7], [3, 7]] as [number, number][];
    const geom = { compound: true as const, paths: [polyGeom(outer), polyGeom(inner)] };
    const xml = buildOmapXml(
      [{ id: 1, symbolId: '521', kind: 'area', geometry: geom }],
      4000,
    );
    expect(xml).toContain('<objects count="2">');
    expect((xml.match(/<object type="1"/g) || []).length).toBe(2);
  });
});
