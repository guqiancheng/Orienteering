/**
 * ISSprOM 2019-2 符号目录、几何快照与示范校园数据。
 * 本文件保持零运行时依赖（不导入 Paper.js），便于在 Node 单测中直接验证。
 */

export type SymbolKind = 'area' | 'line' | 'point';
export type SymbolGroupId = 'buildings' | 'vegetation' | 'terrain' | 'course';
export type PointType = 'tree' | 'start' | 'control' | 'finish' | 'dot';
export type PatternKind = 'scatterTrees' | 'roughOpen' | 'impassableGreen' | 'forbidden';
export type DecorKind = 'ticks' | 'steps';

export interface SymbolDef {
  code: string;
  name: string;
  group: SymbolGroupId;
  kind: SymbolKind;
  layer: string;
  z: number;
  fill?: string;
  stroke?: string;
  sw?: number;
  dash?: number[];
  pattern?: PatternKind;
  decor?: DecorKind;
  decorColor?: string;
  decorSpacing?: number;
  decorLen?: number;
  decorWidth?: number;
  pointType?: PointType;
  desc: string;
}

export interface SymbolGroupDef {
  id: SymbolGroupId;
  title: string;
  swatch: string;
  note: string;
  symbols: string[];
}

export interface SegmentGeom {
  p: [number, number];
  hi: [number, number];
  ho: [number, number];
}

export interface PathGeom {
  compound?: false;
  closed: boolean;
  segments: SegmentGeom[];
}

export interface CompoundPathGeom {
  compound: true;
  paths: PathGeom[];
}

export type Geometry = PathGeom | CompoundPathGeom;

export interface PointSnapshot {
  id: number;
  symbolId: string;
  kind: 'point';
  x: number;
  y: number;
  number?: string | number | null;
}

export interface ShapeSnapshot {
  id: number;
  symbolId: string;
  kind: 'line' | 'area';
  geometry: Geometry;
}

export type SceneObjectSnapshot = PointSnapshot | ShapeSnapshot;

export type DemoSpec =
  | { symbolId: string; kind: 'point'; x: number; y: number; number?: string | number }
  | { symbolId: string; kind?: 'line' | 'area'; geometry: Geometry };

export const MM_PER_UNIT = 0.25;
export const GRID_WORLD = 10;
export const HOME_CENTER = { x: 165, y: 115 };
export const HOME_ZOOM = 1.35;

/** 临时紫色赛事草稿：保存为赛场底图时自动剥离。 */
export const COURSE_DRAFT_SYMBOL_IDS = ['701', '702', '706', '704'] as const;

export const SYMBOL_GROUPS: SymbolGroupDef[] = [
  {
    id: 'buildings',
    title: '建筑与硬质地物',
    swatch: '#30363d',
    note: '黑 / 灰',
    symbols: ['521', '521.1', '501', '505', '515', '518', '520'],
  },
  {
    id: 'vegetation',
    title: '植被与空地',
    swatch: '#9fd683',
    note: '黄 / 绿',
    symbols: ['401', '402', '403', '405', '406', '408', '410', '418'],
  },
  {
    id: 'terrain',
    title: '水体与地貌',
    swatch: '#5bc2e7',
    note: '蓝 / 棕',
    symbols: ['301', '101', '104'],
  },
  {
    id: 'course',
    title: '紫色赛事层',
    swatch: '#a626aa',
    note: '最顶层',
    symbols: ['701', '702', '706', '704', '709', '708'],
  },
];

export const SYMBOLS: Record<string, SymbolDef> = {
  /* ── 建筑与硬质地物 ── */
  '521': {
    code: '521',
    name: '建筑',
    group: 'buildings',
    kind: 'area',
    layer: 'building',
    z: 36,
    fill: '#2f353b',
    stroke: '#0f1317',
    sw: 1.1,
    desc: '深灰填充 + 黑色轮廓',
  },
  '521.1': {
    code: '521.1',
    name: '屋檐 / 廊道',
    group: 'buildings',
    kind: 'area',
    layer: 'canopy',
    z: 34,
    fill: '#cfd5dc',
    stroke: '#3d454f',
    sw: 0.9,
    desc: '浅灰填充 + 黑细边',
  },
  '501': {
    code: '501',
    name: '铺装区 / 硬地',
    group: 'buildings',
    kind: 'area',
    layer: 'paved',
    z: 15,
    fill: '#e8b87d',
    stroke: 'rgba(132,86,28,.38)',
    sw: 0.65,
    desc: '浅棕黄硬质铺装',
  },
  '505': {
    code: '505',
    name: '园路 / 小径',
    group: 'buildings',
    kind: 'line',
    layer: 'path',
    z: 22,
    stroke: '#1c2229',
    sw: 1.5,
    dash: [4.2, 2.5],
    desc: '黑色虚线',
  },
  '515': {
    code: '515',
    name: '可穿越围墙',
    group: 'buildings',
    kind: 'line',
    layer: 'wallPass',
    z: 24,
    stroke: '#4b5563',
    sw: 1.05,
    desc: '细灰线，可通行',
  },
  '518': {
    code: '518',
    name: '不可穿越高墙 / 栅栏',
    group: 'buildings',
    kind: 'line',
    layer: 'wallHigh',
    z: 26,
    stroke: '#13171c',
    sw: 2.6,
    decor: 'ticks',
    decorColor: '#13171c',
    decorSpacing: 7,
    decorLen: 2.8,
    decorWidth: 1.25,
    desc: '粗黑线 + 短齿',
  },
  '520': {
    code: '520',
    name: '台阶 / 楼梯',
    group: 'buildings',
    kind: 'line',
    layer: 'steps',
    z: 28,
    stroke: '#1e2329',
    sw: 1.25,
    decor: 'steps',
    decorColor: '#1e2329',
    decorSpacing: 2.8,
    decorLen: 4.2,
    decorWidth: 1.15,
    desc: '横档线，表示台阶',
  },

  /* ── 植被与空地 ── */
  '401': {
    code: '401',
    name: '开阔空地',
    group: 'vegetation',
    kind: 'area',
    layer: 'terrain',
    z: 10,
    fill: '#fcd15b',
    desc: '黄色纯色填充',
  },
  '402': {
    code: '402',
    name: '半开阔地',
    group: 'vegetation',
    kind: 'area',
    layer: 'terrain',
    z: 10,
    fill: '#fbe7a1',
    pattern: 'roughOpen',
    desc: '浅黄底 + 白色点阵',
  },
  '403': {
    code: '403',
    name: '散树空地',
    group: 'vegetation',
    kind: 'area',
    layer: 'terrain',
    z: 10,
    fill: '#fcd15b',
    pattern: 'scatterTrees',
    desc: '黄底 + 绿点阵 Pattern',
  },
  '405': {
    code: '405',
    name: '可跑林地',
    group: 'vegetation',
    kind: 'area',
    layer: 'terrain',
    z: 10,
    fill: '#ffffff',
    stroke: 'rgba(140,150,162,.30)',
    sw: 0.5,
    desc: '白底，标准可跑林',
  },
  '406': {
    code: '406',
    name: '慢跑林地',
    group: 'vegetation',
    kind: 'area',
    layer: 'terrain',
    z: 10,
    fill: '#9fd683',
    desc: '浅绿填充',
  },
  '408': {
    code: '408',
    name: '难通行植被',
    group: 'vegetation',
    kind: 'area',
    layer: 'terrain',
    z: 10,
    fill: '#4caf50',
    desc: '中绿填充',
  },
  '410': {
    code: '410',
    name: '不可穿越植被',
    group: 'vegetation',
    kind: 'area',
    layer: 'terrain',
    z: 10,
    fill: '#1b6b2e',
    pattern: 'impassableGreen',
    desc: '深绿 + 暗纹 Pattern',
  },
  '418': {
    code: '418',
    name: '独立树',
    group: 'vegetation',
    kind: 'point',
    layer: 'pointNature',
    z: 19,
    pointType: 'tree',
    stroke: '#1b6b2e',
    desc: '绿圈点符号',
  },

  /* ── 水体与地貌 ── */
  '301': {
    code: '301',
    name: '不可穿越水体',
    group: 'terrain',
    kind: 'area',
    layer: 'water',
    z: 12,
    fill: '#5bc2e7',
    stroke: '#15202b',
    sw: 1.0,
    desc: '蓝色填充 + 黑边',
  },
  '101': {
    code: '101',
    name: '等高线',
    group: 'terrain',
    kind: 'line',
    layer: 'contour',
    z: 18,
    stroke: '#b86b29',
    sw: 1.0,
    desc: '棕色曲线',
  },
  '104': {
    code: '104',
    name: '土崖 / 陡坎',
    group: 'terrain',
    kind: 'line',
    layer: 'contour',
    z: 18,
    stroke: '#b86b29',
    sw: 1.7,
    decor: 'ticks',
    decorColor: '#b86b29',
    decorSpacing: 5.4,
    decorLen: 2.4,
    decorWidth: 1.1,
    desc: '棕色带齿线',
  },

  /* ── 紫色赛事层 ── */
  '701': {
    code: '701',
    name: '起点',
    group: 'course',
    kind: 'point',
    layer: 'event',
    z: 50,
    pointType: 'start',
    stroke: '#a626aa',
    desc: '紫色三角形',
  },
  '702': {
    code: '702',
    name: '检查点',
    group: 'course',
    kind: 'point',
    layer: 'event',
    z: 50,
    pointType: 'control',
    stroke: '#a626aa',
    desc: '紫圆圈 + 自动递增编号',
  },
  '706': {
    code: '706',
    name: '终点',
    group: 'course',
    kind: 'point',
    layer: 'event',
    z: 50,
    pointType: 'finish',
    stroke: '#a626aa',
    desc: '双紫圆圈',
  },
  '704': {
    code: '704',
    name: '连线',
    group: 'course',
    kind: 'line',
    layer: 'event',
    z: 50,
    stroke: '#a626aa',
    sw: 1.8,
    desc: '紫色赛段连线',
  },
  '709': {
    code: '709',
    name: '禁入区域',
    group: 'course',
    kind: 'area',
    layer: 'event',
    z: 50,
    fill: 'rgba(166,38,170,0.10)',
    stroke: 'rgba(166,38,170,0.34)',
    sw: 0.55,
    pattern: 'forbidden',
    desc: '紫色斜线网格 Pattern',
  },
  '708': {
    code: '708',
    name: '不可穿越边界',
    group: 'course',
    kind: 'line',
    layer: 'event',
    z: 50,
    stroke: '#a626aa',
    sw: 3.2,
    desc: '粗紫线',
  },
};

export const LAYER_ORDER = [
  'ref',
  'terrain',
  'water',
  'paved',
  'contour',
  'pointNature',
  'path',
  'wallPass',
  'wallHigh',
  'steps',
  'canopy',
  'building',
  'event',
  'gpx',
  'overlay',
] as const;

export type LayerId = (typeof LAYER_ORDER)[number];

export const EXPORT_LAYER_IDS: LayerId[] = [
  'terrain',
  'water',
  'paved',
  'contour',
  'pointNature',
  'path',
  'wallPass',
  'wallHigh',
  'steps',
  'canopy',
  'building',
  'event',
];

export const HELPER_LAYER_IDS: LayerId[] = ['ref', 'gpx', 'overlay'];

export function symById(id: string): SymbolDef | undefined {
  return SYMBOLS[id];
}

export function kindLabel(sym: SymbolDef): string {
  const base = sym.kind === 'area' ? '面' : sym.kind === 'line' ? '线' : '点';
  return (sym.group === 'course' ? '赛事·' : '') + base;
}

export function isEventSym(sym: SymbolDef): boolean {
  return sym.group === 'course';
}

export function isCourseDraftSymbol(symbolId: string): boolean {
  return (COURSE_DRAFT_SYMBOL_IDS as readonly string[]).includes(symbolId);
}

/** 导出赛场底图时剔除临时紫色赛事草稿（701/702/706/704）。 */
export function filterObjectsForBaseMap<T extends { symbolId: string }>(objects: T[]): T[] {
  return objects.filter((obj) => !isCourseDraftSymbol(obj.symbolId));
}

export function escapeHtml(value: string): string {
  return String(value).replace(/[&<>"']/g, (ch) => {
    const map: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return map[ch] ?? ch;
  });
}

export function iconStroke(sym: SymbolDef): string {
  if (sym.stroke) return sym.stroke;
  switch (sym.code) {
    case '401':
    case '403':
      return '#d7b143';
    case '402':
      return '#d9c06c';
    case '405':
      return '#cbd5e0';
    case '406':
      return '#70b25f';
    case '408':
      return '#338238';
    case '410':
      return '#0c451b';
    default:
      return '#cbd5e1';
  }
}

export function symbolIconHTML(sym: SymbolDef): string {
  const sid = sym.code.replace(/[^a-zA-Z0-9]/g, '');
  if (sym.kind === 'area') {
    let fill = sym.fill || '#ffffff';
    let defs = '';
    if (sym.pattern === 'scatterTrees') {
      defs = `<pattern id="ip-${sid}" width="6" height="6" patternUnits="userSpaceOnUse"><rect width="6" height="6" fill="#fcd15b"/><circle cx="3" cy="3" r="1.05" fill="#2e8b3d"/></pattern>`;
      fill = `url(#ip-${sid})`;
    } else if (sym.pattern === 'roughOpen') {
      defs = `<pattern id="ip-${sid}" width="6" height="6" patternUnits="userSpaceOnUse"><rect width="6" height="6" fill="#fbe7a1"/><circle cx="3" cy="3" r="0.9" fill="#ffffff"/></pattern>`;
      fill = `url(#ip-${sid})`;
    } else if (sym.pattern === 'impassableGreen') {
      defs = `<pattern id="ip-${sid}" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="5" height="5" fill="#1b6b2e"/><line x1="0" y1="0" x2="0" y2="5" stroke="#0a4219" stroke-width="1.5"/></pattern>`;
      fill = `url(#ip-${sid})`;
    } else if (sym.pattern === 'forbidden') {
      defs = `<pattern id="ip-${sid}" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="5" height="5" fill="rgba(166,38,170,.11)"/><line x1="0" y1="0" x2="0" y2="5" stroke="#a626aa" stroke-width="1.5"/></pattern>`;
      fill = `url(#ip-${sid})`;
    }
    const stroke = iconStroke(sym);
    const sw = sym.code === '521' ? 1.6 : 1.1;
    return `<svg viewBox="0 0 42 30" aria-hidden="true"><defs>${defs}</defs><rect x="5" y="5" width="32" height="20" rx="1.4" fill="${escapeHtml(fill)}" stroke="${escapeHtml(stroke)}" stroke-width="${sw}"/></svg>`;
  }
  if (sym.kind === 'line') {
    const color = sym.stroke || '#1c2229';
    const lw = Math.max(1.4, Math.min(5, (sym.sw || 1.2) * 1.35));
    let body = '';
    if (sym.code === '101' || sym.code === '104' || sym.code === '704' || sym.code === '708') {
      body = `<path d="M4.5 18 C 11 7, 17 23, 23 14 S 32 8, 37.5 15" fill="none" stroke="${escapeHtml(color)}" stroke-width="${lw}" stroke-linecap="round"/>`;
    } else {
      const dash = sym.dash
        ? ` stroke-dasharray="${sym.dash.map((v) => (v * 1.05).toFixed(1)).join(' ')}"`
        : '';
      const sw = sym.code === '515' ? 1.7 : sym.code === '505' ? 2.0 : lw;
      body = `<path d="M5 15 H37" fill="none" stroke="${escapeHtml(color)}" stroke-width="${sw}" stroke-linecap="round"${dash}/>`;
    }
    if (sym.decor === 'ticks') {
      const y2 = sym.code === '104' ? 19.5 : 21.5;
      body += `<path d="M11 14.5v${(y2 - 14.5).toFixed(1)}M19 14.5v${(y2 - 14.5).toFixed(1)}M27 14.5v${(y2 - 14.5).toFixed(1)}M35 14.5v${(y2 - 14.5).toFixed(1)}" stroke="${escapeHtml(sym.decorColor || color)}" stroke-width="1.25" stroke-linecap="round"/>`;
    } else if (sym.decor === 'steps') {
      body += `<path d="M10 10.8v8.4M16 10.8v8.4M22 10.8v8.4M28 10.8v8.4M34 10.8v8.4" stroke="${escapeHtml(sym.decorColor || color)}" stroke-width="1.25" stroke-linecap="round"/>`;
    }
    return `<svg viewBox="0 0 42 30" aria-hidden="true">${body}</svg>`;
  }
  const c = sym.stroke || '#a626aa';
  if (sym.pointType === 'tree') {
    return `<svg viewBox="0 0 42 30" aria-hidden="true"><circle cx="21" cy="15" r="6.8" fill="#ffffff" stroke="${escapeHtml(c)}" stroke-width="2.1"/></svg>`;
  }
  if (sym.pointType === 'start') {
    return `<svg viewBox="0 0 42 30" aria-hidden="true"><path d="M21 6.3 28.8 21.6H13.2L21 6.3Z" fill="none" stroke="${escapeHtml(c)}" stroke-width="2.2" stroke-linejoin="round"/></svg>`;
  }
  if (sym.pointType === 'control') {
    return `<svg viewBox="0 0 42 30" aria-hidden="true"><circle cx="18.5" cy="16.5" r="6.8" fill="none" stroke="${escapeHtml(c)}" stroke-width="2.1"/><text x="25.2" y="11.4" font-size="10" font-weight="700" fill="${escapeHtml(c)}" font-family="Arial, sans-serif">1</text></svg>`;
  }
  if (sym.pointType === 'finish') {
    return `<svg viewBox="0 0 42 30" aria-hidden="true"><circle cx="21" cy="15" r="7.4" fill="none" stroke="${escapeHtml(c)}" stroke-width="2.1"/><circle cx="21" cy="15" r="4.4" fill="none" stroke="${escapeHtml(c)}" stroke-width="2.1"/></svg>`;
  }
  return `<svg viewBox="0 0 42 30" aria-hidden="true"><circle cx="21" cy="15" r="4" fill="${escapeHtml(c)}"/></svg>`;
}

export function getToolHint(
  tool: string,
  pointPlace: boolean,
  sym: SymbolDef,
): string {
  if (sym.kind === 'point' && tool === 'select') {
    if (pointPlace) {
      return `<b>点符号</b>：单击画布放置「${escapeHtml(sym.code)} ${escapeHtml(sym.name)}」；按 V / 点击选择工具可切回选择模式；Esc 取消选择`;
    }
    return `<b>选择</b>：拖拽移动对象；Shift+单击多选；再次点击右侧「${escapeHtml(sym.code)} ${escapeHtml(sym.name)}」可继续放置点符号`;
  }
  switch (tool) {
    case 'select':
      return '<b>选择</b>：拖拽移动对象；Shift+单击多选；参考底图未锁定时可 Alt+拖拽底图；滚轮缩放，空格 / 中键平移画布';
    case 'node':
      return '<b>节点编辑</b>：拖拽锚点与贝塞尔手柄；双击线段加点；选中节点按 Delete 删点';
    case 'pen':
      return '<b>曲线</b>：单击加点，按住 Shift 强制水平/垂直；拖拽拉出平滑手柄；<b>右键</b> / 双击 / Enter 结束（Ctrl+单击闭合）；Esc 取消';
    case 'ortho':
      return sym.kind === 'area'
        ? '<b>直角</b>：依次单击直角顶点，自动吸附 90°；<b>右键</b> / 双击 / Enter 完成并自动闭合垂直角；Esc 取消'
        : '<b>直角</b>：依次单击直角顶点；<b>右键</b> / 双击 / Enter 完成（Ctrl+单击闭合）；Esc 取消';
    case 'polygon':
      return '<b>多边形</b>：单击添加顶点；<b>右键</b> / 双击 / Enter 闭合成面；Esc 取消';
    case 'circle':
      return sym.kind === 'point'
        ? '<b>圆形 / 点符号</b>：单击画布放置点符号；<b>右键</b>或 Esc 恢复选择鼠标'
        : '<b>圆形</b>：按住并拖拽绘制圆形；<b>右键</b>或 Esc 取消并恢复选择鼠标';
    default:
      return '';
  }
}

/* ───────── 几何构造（纯数据） ───────── */

export function polyGeom(points: [number, number][], closed = true): PathGeom {
  return {
    compound: false,
    closed,
    segments: points.map(([x, y]) => ({ p: [x, y], hi: [0, 0], ho: [0, 0] })),
  };
}

export function rectGeom(x: number, y: number, w: number, h: number): PathGeom {
  return polyGeom(
    [
      [x, y],
      [x + w, y],
      [x + w, y + h],
      [x, y + h],
    ],
    true,
  );
}

interface SmoothAnchor {
  x: number;
  y: number;
  hi?: [number, number];
  ho?: [number, number];
}

export function smoothGeom(anchors: SmoothAnchor[], closed = false): PathGeom {
  return {
    compound: false,
    closed,
    segments: anchors.map((a) => ({
      p: [a.x, a.y],
      hi: a.hi || [0, 0],
      ho: a.ho || [0, 0],
    })),
  };
}

export function ellipseGeom(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
): PathGeom {
  const k = 0.5522847498307936;
  const kx = k * rx;
  const ky = k * ry;
  const seg = (
    px: number,
    py: number,
    hix: number,
    hiy: number,
    hox: number,
    hoy: number,
  ): SegmentGeom => ({ p: [px, py], hi: [hix, hiy], ho: [hox, hoy] });
  return {
    compound: false,
    closed: true,
    segments: [
      seg(cx + rx, cy, 0, -ky, 0, ky),
      seg(cx, cy + ry, kx, 0, -kx, 0),
      seg(cx - rx, cy, 0, ky, 0, -ky),
      seg(cx, cy - ry, -kx, 0, kx, 0),
    ],
  };
}

export function circleGeometry(
  center: { x: number; y: number },
  radius: number,
): PathGeom {
  const k = 0.5522847498307936 * radius;
  const cx = center.x;
  const cy = center.y;
  const seg = (
    px: number,
    py: number,
    hix: number,
    hiy: number,
    hox: number,
    hoy: number,
  ): SegmentGeom => ({ p: [px, py], hi: [hix, hiy], ho: [hox, hoy] });
  return {
    compound: false,
    closed: true,
    segments: [
      seg(cx + radius, cy, 0, -k, 0, k),
      seg(cx, cy + radius, k, 0, -k, 0),
      seg(cx - radius, cy, 0, k, 0, -k),
      seg(cx, cy - radius, -k, 0, k, 0),
    ],
  };
}

/** 示范校园片段（24 符号与完整编辑/导出示范数据）。 */
export function buildDemoSpecs(): DemoSpec[] {
  const specs: DemoSpec[] = [];
  const area = (symbolId: string, geometry: Geometry) =>
    specs.push({ symbolId, kind: 'area', geometry });
  const line = (symbolId: string, geometry: Geometry) =>
    specs.push({ symbolId, kind: 'line', geometry });
  const point = (symbolId: string, x: number, y: number, number?: string | number) => {
    const s: DemoSpec = { symbolId, kind: 'point', x, y };
    if (number !== undefined) s.number = number;
    specs.push(s);
  };

  // 校园底图：405 可跑林地（白色纸面区域）→ 植被 / 水体
  area('405', polyGeom([[8, 14], [332, 14], [336, 230], [8, 230]]));
  area('402', polyGeom([[22, 92], [46, 92], [46, 128], [22, 128]]));
  area('406', polyGeom([[18, 148], [100, 146], [112, 224], [22, 226]]));
  area('408', polyGeom([[116, 150], [168, 154], [172, 208], [118, 220]]));
  area('410', polyGeom([[176, 158], [216, 158], [216, 208], [180, 211]]));
  area('406', polyGeom([[216, 150], [328, 150], [332, 226], [210, 226]]));
  area('301', ellipseGeom(274, 189, 37, 23));
  area('401', rectGeom(220, 34, 86, 58));
  area('403', rectGeom(220, 102, 88, 50));

  // 硬质铺装与建筑
  area('501', polyGeom([[48, 30], [204, 30], [208, 130], [50, 130]]));
  area('521.1', rectGeom(146, 112, 27, 9));
  // 521 建筑：外轮廓顺时针，中庭天井逆时针形成洞（演示挖洞结果与复合路径）
  const building: CompoundPathGeom = {
    compound: true,
    paths: [
      {
        closed: true,
        segments: ([[58, 42], [166, 42], [166, 112], [58, 112]] as [number, number][]).map(
          ([x, y]) => ({ p: [x, y], hi: [0, 0], ho: [0, 0] }),
        ),
      },
      {
        closed: true,
        segments: ([[93, 65], [93, 92], [131, 92], [131, 65]] as [number, number][]).map(
          ([x, y]) => ({ p: [x, y], hi: [0, 0], ho: [0, 0] }),
        ),
      },
    ],
  };
  area('521', building);
  line('520', polyGeom([[158, 123], [158, 132]], false));

  // 道路与线条
  line(
    '505',
    smoothGeom([
      { x: 208, y: 98, hi: [0, 0], ho: [14, 10] },
      { x: 240, y: 118, hi: [-10, -6], ho: [4, 14] },
      { x: 252, y: 150, hi: [-2, -12], ho: [-2, 8] },
      { x: 246, y: 166, hi: [0, -6], ho: [0, 0] },
    ]),
  );
  line(
    '505',
    smoothGeom([
      { x: 120, y: 131, hi: [0, 0], ho: [0, 16] },
      { x: 118, y: 175, hi: [0, -14], ho: [0, 16] },
      { x: 116, y: 222, hi: [0, -14], ho: [0, 0] },
    ]),
  );
  line('515', polyGeom([[210, 118], [210, 150]], false));
  line('518', polyGeom([[14, 36], [14, 142], [24, 142]], false));

  // 等高线 / 土崖
  line(
    '101',
    smoothGeom([
      { x: 26, y: 140, hi: [0, 0], ho: [12, 4] },
      { x: 52, y: 158, hi: [-8, -8], ho: [10, 10] },
      { x: 64, y: 188, hi: [-2, -12], ho: [0, 12] },
      { x: 54, y: 218, hi: [4, -10], ho: [0, 0] },
    ]),
  );
  line(
    '101',
    smoothGeom([
      { x: 38, y: 142, hi: [0, 0], ho: [12, 4] },
      { x: 64, y: 160, hi: [-8, -8], ho: [10, 10] },
      { x: 78, y: 188, hi: [-2, -12], ho: [0, 12] },
      { x: 68, y: 222, hi: [4, -10], ho: [0, 0] },
    ]),
  );
  line(
    '104',
    smoothGeom([
      { x: 166, y: 182, hi: [0, 0], ho: [4, 8] },
      { x: 173, y: 196, hi: [-2, -6], ho: [1, 6] },
      { x: 174, y: 210, hi: [0, -5], ho: [0, 0] },
    ]),
  );

  // 紫色赛事层：禁入区 / 边界 / 赛段 / 起点 / 检查点 / 终点
  area('709', rectGeom(178, 72, 24, 38));
  line('708', polyGeom([[174, 66], [208, 66], [208, 116], [174, 116]], false));
  line('704', polyGeom([[190, 46], [300, 42]], false));
  line('704', polyGeom([[300, 42], [286, 148]], false));
  line('704', polyGeom([[286, 148], [234, 188]], false));
  line('704', polyGeom([[234, 188], [176, 126]], false));
  point('701', 190, 46);
  point('702', 300, 42, 1);
  point('702', 286, 148, 2);
  point('702', 234, 188, 3);
  point('706', 176, 126);

  // 独立树
  for (const [x, y] of [[213, 48], [213, 92], [196, 140], [64, 139], [188, 200], [318, 164]]) {
    point('418', x, y);
  }
  return specs;
}

export function circleRadiusGeometry(
  center: { x: number; y: number },
  point: { x: number; y: number },
): PathGeom | null {
  const radius = Math.hypot(point.x - center.x, point.y - center.y);
  if (radius < 0.01) return null;
  return circleGeometry(center, radius);
}
