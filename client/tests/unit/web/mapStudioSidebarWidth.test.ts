import { describe, expect, it } from 'vitest';
import { computeSidebarWidth } from '../../../src/web/map-studio/MapStudioPage';

describe('computeSidebarWidth', () => {
  it('按布局右缘换算：gutter 15px 时在分割条中心按下宽度保持 360', () => {
    // 视口 1440，布局右缘 1425，侧栏 360 → 分割条中心 x = 1425 - 360 - 3 + 3 = 1062
    expect(computeSidebarWidth(1425, 1062)).toBe(360);
  });
  it('无 gutter 时同样成立', () => {
    expect(computeSidebarWidth(1440, 1077)).toBe(360);
  });
  it('钳制在 280–560', () => {
    expect(computeSidebarWidth(1440, 1400)).toBe(280);
    expect(computeSidebarWidth(1440, 100)).toBe(560);
  });
});
