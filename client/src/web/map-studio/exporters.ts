/**
 * 导出层：SVG 文本 → PNG Blob（白底、留边、2×/3×）、.omap XML 生成与下载辅助。
 * 保持不依赖 Paper.js 运行时，纯函数可在 Node 单测中验证。
 */
import {
  filterObjectsForBaseMap,
  SYMBOLS,
  type Geometry,
  type PathGeom,
  type SceneObjectSnapshot,
  type SymbolDef,
} from './symbols';

export interface Point2 {
  x: number;
  y: number;
}

export interface RenderedPng {
  blob: Blob;
  width: number;
  height: number;
  factor: number;
}

export function filterCourseDraftObjects(
  objects: SceneObjectSnapshot[],
): SceneObjectSnapshot[] {
  return filterObjectsForBaseMap(objects);
}

function cubicAt(p0: Point2, c1: Point2, c2: Point2, p3: Point2, t: number): Point2 {
  const mt = 1 - t;
  const a = mt * mt * mt;
  const b = 3 * mt * mt * t;
  const c = 3 * mt * t * t;
  const d = t * t * t;
  return {
    x: a * p0.x + b * c1.x + c * c2.x + d * p3.x,
    y: a * p0.y + b * c1.y + c * c2.y + d * p3.y,
  };
}

/** 将路径几何按贝塞尔曲线采样为折线点（线 / 面导出 .omap 使用）。 */
export function samplePathPoints(geom: PathGeom): Point2[] {
  const segs = geom.segments;
  if (!segs.length) return [];
  const points: Point2[] = [];
  for (let i = 0; i < segs.length; i += 1) {
    const s1 = segs[i];
    const hasNext = i < segs.length - 1 || geom.closed;
    const s2 = hasNext ? segs[(i + 1) % segs.length] : null;
    if (i === 0) points.push({ x: s1.p[0], y: s1.p[1] });
    if (!s2) break;
    const linear =
      s1.ho[0] === 0 && s1.ho[1] === 0 && s2.hi[0] === 0 && s2.hi[1] === 0;
    if (linear) {
      points.push({ x: s2.p[0], y: s2.p[1] });
    } else {
      const p0 = { x: s1.p[0], y: s1.p[1] };
      const c1 = { x: s1.p[0] + s1.ho[0], y: s1.p[1] + s1.ho[1] };
      const c2 = { x: s2.p[0] + s2.hi[0], y: s2.p[1] + s2.hi[1] };
      const p3 = { x: s2.p[0], y: s2.p[1] };
      for (let s = 1; s <= 8; s += 1) {
        points.push(cubicAt(p0, c1, c2, p3, s / 8));
      }
    }
  }
  const clean: Point2[] = [];
  for (const pt of points) {
    const prev = clean[clean.length - 1];
    if (!prev || Math.hypot(pt.x - prev.x, pt.y - prev.y) > 0.4) clean.push(pt);
  }
  if (geom.closed && clean.length > 1) {
    const first = clean[0];
    const last = clean[clean.length - 1];
    if (Math.hypot(first.x - last.x, first.y - last.y) > 0.5) {
      clean.push({ x: first.x, y: first.y });
    }
  }
  return clean;
}

/* ───────── .omap（OpenOrienteering Mapper XML 基本结构） ───────── */

export const OMAP_COLORS = [
  { name: 'Purple for course overprint', hex: '#a626aa' },
  { name: 'White', hex: '#ffffff' },
  { name: 'Black', hex: '#000000' },
  { name: 'Grey', hex: '#4b5563' },
  { name: 'Light grey', hex: '#cfd5dc' },
  { name: 'Yellow', hex: '#fcd15b' },
  { name: 'Light yellow', hex: '#fbe7a1' },
  { name: 'Light green', hex: '#9fd683' },
  { name: 'Green', hex: '#4caf50' },
  { name: 'Dark green', hex: '#1b6b2e' },
  { name: 'Blue', hex: '#5bc2e7' },
  { name: 'Brown', hex: '#b86b29' },
  { name: 'Buff / paved', hex: '#e8b87d' },
  { name: 'Dark grey / building', hex: '#2f353b' },
];

export const OMAP_COLOR_INDEX: Record<string, number> = {
  '521': 13,
  '521.1': 4,
  '501': 12,
  '505': 2,
  '515': 3,
  '518': 2,
  '520': 2,
  '401': 5,
  '402': 6,
  '403': 5,
  '405': 1,
  '406': 7,
  '408': 8,
  '410': 9,
  '418': 9,
  '301': 10,
  '101': 11,
  '104': 11,
  '701': 0,
  '702': 0,
  '706': 0,
  '704': 0,
  '709': 0,
  '708': 0,
};

export function omapSymbolId(sym: SymbolDef): string {
  return sym.code.replace(/[^0-9]/g, '');
}

export function hexToRgb01(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return [0, 0, 0];
  const n = Number.parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

export function xmlEsc(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function pathsOfGeometry(geometry: Geometry): PathGeom[] {
  return geometry.compound ? geometry.paths : [geometry];
}

export function buildOmapXml(
  objects: SceneObjectSnapshot[],
  mapScale: number,
): string {
  const lines: string[] = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push('<map xmlns="http://openorienteering.org/apps/mapper/xml/v2" version="9">');
  lines.push(
    `  <notes>Web-OCAD Lite export · ISSprOM 2019-2 · scale 1:${mapScale}</notes>`,
  );
  lines.push(`  <georeferencing scale="${mapScale}">`);
  lines.push('    <projected_crs id="Local"/>');
  lines.push('  </georeferencing>');
  lines.push(`  <colors count="${OMAP_COLORS.length}">`);
  OMAP_COLORS.forEach((c, i) => {
    const [r, g, b] = hexToRgb01(c.hex);
    lines.push(
      `    <color priority="${i}" name="${xmlEsc(c.name)}" opacity="1"><rgb method="custom" r="${r.toFixed(4)}" g="${g.toFixed(4)}" b="${b.toFixed(4)}"/></color>`,
    );
  });
  lines.push('  </colors>');
  const allSymbolIds = Object.keys(SYMBOLS);
  lines.push(`  <symbols count="${allSymbolIds.length}" id="ISSprOM 2019-2">`);
  for (const key of allSymbolIds) {
    const sym = SYMBOLS[key];
    const sid = omapSymbolId(sym);
    const ci = OMAP_COLOR_INDEX[key] !== undefined ? OMAP_COLOR_INDEX[key] : 2;
    if (sym.kind === 'point') {
      lines.push(
        `    <symbol type="1" id="${sid}" code="${xmlEsc(sym.code)}" name="${xmlEsc(sym.name)}">`,
      );
      lines.push(
        '      <point_symbol rotatable="false" inner_radius="0" inner_color="-1" outer_width="0" outer_color="-1" elements="0"/>',
      );
      lines.push('    </symbol>');
    } else if (sym.kind === 'line') {
      const lw = Math.round((sym.sw || 1) * 250);
      const dashLen = sym.dash ? Math.round(sym.dash[0] * 250) : 4000;
      const breakLen = sym.dash ? Math.round(sym.dash[1] * 250) : 1000;
      lines.push(
        `    <symbol type="2" id="${sid}" code="${xmlEsc(sym.code)}" name="${xmlEsc(sym.name)}">`,
      );
      lines.push(
        `      <line_symbol color="${ci}" line_width="${lw}" minimum_length="0" join_style="1" cap_style="0" start_offset="0" end_offset="0" segment_length="4000" end_length="0" show_at_least_one_symbol="true" minimum_mid_symbol_count="0" minimum_mid_symbol_count_when_closed="0" dash_length="${dashLen}" break_length="${breakLen}" dashes_in_group="1" in_group_break_length="500" mid_symbols_per_spot="1" mid_symbol_distance="0"/>`,
      );
      lines.push('    </symbol>');
    } else {
      lines.push(
        `    <symbol type="4" id="${sid}" code="${xmlEsc(sym.code)}" name="${xmlEsc(sym.name)}">`,
      );
      lines.push(
        `      <area_symbol inner_color="${ci}" min_area="0" patterns="${sym.pattern ? 1 : 0}"/>`,
      );
      lines.push('    </symbol>');
    }
  }
  lines.push('  </symbols>');

  const objectXml: string[] = [];
  for (const snap of objects) {
    const sym = SYMBOLS[snap.symbolId];
    if (!sym) continue;
    const sid = omapSymbolId(sym);
    const coord = (pt: Point2, flags?: number) => {
      const x = Math.round(pt.x * 250);
      const y = Math.round(pt.y * 250);
      return flags !== undefined
        ? `<coord x="${x}" y="${y}" flags="${flags}"/>`
        : `<coord x="${x}" y="${y}"/>`;
    };
    if (snap.kind === 'point') {
      objectXml.push(
        [
          `      <object type="0" symbol="${sid}">`,
          '        <coords count="1">',
          '          ' + coord({ x: snap.x, y: snap.y }),
          '        </coords>',
          '      </object>',
        ].join('\n'),
      );
      continue;
    }
    if (sym.kind === 'point') continue;
    const paths = pathsOfGeometry(snap.geometry);
    for (const path of paths) {
      const pts = samplePathPoints(path);
      if (!pts.length) continue;
      const closed = !!path.closed;
      const out: string[] = [];
      out.push(`      <object type="1" symbol="${sid}">`);
      out.push(`        <coords count="${pts.length}">`);
      pts.forEach((pt, idx) => {
        const isClosing = closed && idx === pts.length - 1 && idx > 0;
        out.push('          ' + coord(pt, isClosing ? 18 : undefined));
      });
      out.push('        </coords>');
      if (sym.kind === 'area') {
        out.push('        <pattern rotation="0">');
        out.push('          <coord x="0" y="0"/>');
        out.push('        </pattern>');
      }
      out.push('      </object>');
      objectXml.push(out.join('\n'));
    }
  }
  lines.push('  <parts count="1" current="0">');
  lines.push('    <part name="main layer">');
  lines.push(`      <objects count="${objectXml.length}">`);
  for (const o of objectXml) lines.push(o);
  lines.push('      </objects>');
  lines.push('    </part>');
  lines.push('  </parts>');
  lines.push('</map>');
  return lines.join('\n') + '\n';
}

/* ───────── 文件名为下载辅助 ───────── */

export function timestampForFile(date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

export function exportFileName(prefix: string, extension: string): string {
  return `${prefix}-${timestampForFile()}.${extension}`;
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    try {
      a.remove();
    } catch {
      /* noop */
    }
    URL.revokeObjectURL(url);
  }, 800);
}

export interface PngDimensionOptions {
  maxSide?: number;
  maxPixels?: number;
}

export function fitPngDimensions(
  width: number,
  height: number,
  options: PngDimensionOptions = {},
): { width: number; height: number } {
  const maxSide = options.maxSide ?? 9000;
  const maxPixels = options.maxPixels ?? Number.POSITIVE_INFINITY;
  let outW = Math.max(1, Math.round(width));
  let outH = Math.max(1, Math.round(height));
  let limit = Math.min(1, maxSide / Math.max(outW, outH));
  const pixels = outW * outH;
  if (pixels > maxPixels) {
    limit = Math.min(limit, Math.sqrt(maxPixels / pixels));
  }
  if (limit < 1) {
    outW = Math.max(1, Math.floor(outW * limit));
    outH = Math.max(1, Math.floor(outH * limit));
  }
  while (outW * outH > maxPixels && outH > 1) {
    outH -= 1;
  }
  return { width: outW, height: outH };
}

/**
 * 将 Paper.js 导出的 SVG 文本按倍率栅格化：白底、1.5 mm 纸面留边（6 世界单位），
 * 输出 2× → 8px/世界单位、3× → 12px/世界单位，默认边长上限 9000 px；
 * 保存为赛事底图时可传 maxPixels 以匹配后端底图解码像素上限。
 */
export async function svgTextToPngBlob(
  svgText: string,
  factor: 2 | 3,
  options: PngDimensionOptions = {},
): Promise<RenderedPng> {
  const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
  if (doc.getElementsByTagName('parsererror').length) {
    throw new Error('SVG 序列化异常');
  }
  const root = doc.documentElement;
  let minX = 0;
  let minY = 0;
  let vbW = 0;
  let vbH = 0;
  const vb = root.getAttribute('viewBox');
  if (vb) {
    const nums = vb.trim().split(/[\s,]+/).map(Number);
    if (nums.length === 4 && nums.every((n) => Number.isFinite(n))) {
      [minX, minY, vbW, vbH] = nums;
    }
  }
  if (!(vbW > 0 && vbH > 0)) {
    vbW = Number.parseFloat(root.getAttribute('width') || '') || 0;
    vbH = Number.parseFloat(root.getAttribute('height') || '') || 0;
    root.setAttribute('viewBox', `0 0 ${vbW} ${vbH}`);
  }
  if (!(vbW > 0 && vbH > 0)) throw new Error('无法计算导出边界');

  // 白色纸张留边（1.5 mm 纸面），确保边缘干净且不裁切轮廓
  const margin = 6;
  minX -= margin;
  minY -= margin;
  vbW += margin * 2;
  vbH += margin * 2;
  root.setAttribute('viewBox', `${minX} ${minY} ${vbW} ${vbH}`);

  const pxPerUnit = 4 * factor;
  const { width: outW, height: outH } = fitPngDimensions(
    vbW * pxPerUnit,
    vbH * pxPerUnit,
    options,
  );
  root.setAttribute('width', String(outW));
  root.setAttribute('height', String(outH));

  const bg = doc.createElementNS('http://www.w3.org/2000/svg', 'rect');
  bg.setAttribute('x', String(minX));
  bg.setAttribute('y', String(minY));
  bg.setAttribute('width', String(vbW));
  bg.setAttribute('height', String(vbH));
  bg.setAttribute('fill', '#ffffff');
  root.insertBefore(bg, root.firstChild);

  const svgOut = new XMLSerializer().serializeToString(doc);
  const svgBlob = new Blob([svgOut], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(svgBlob);
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('SVG 渲染为 Canvas 失败'));
      img.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D 不可用');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, outW, outH);
    ctx.drawImage(img, 0, 0, outW, outH);
    const pngBlob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/png'),
    );
    if (!pngBlob) throw new Error('PNG 编码失败');
    return { blob: pngBlob, width: outW, height: outH, factor };
  } finally {
    URL.revokeObjectURL(url);
  }
}
