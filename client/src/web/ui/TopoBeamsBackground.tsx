import { useReducedMotion } from 'framer-motion';
import { cn } from './cn';
import './web-ui.css';

export interface TopoBeamsBackgroundProps {
  className?: string;
}

const CONTOUR_GROUPS = [
  { cx: 260, cy: 210, rx: 120, ry: 80, stepX: 58, stepY: 42, rotate: -18, rings: 6, soft: false },
  { cx: 940, cy: 600, rx: 140, ry: 92, stepX: 64, stepY: 46, rotate: 14, rings: 6, soft: false },
  { cx: 620, cy: 400, rx: 260, ry: 150, stepX: 90, stepY: 58, rotate: -6, rings: 5, soft: true },
] as const;

/**
 * Aceternity UI 光束背景的轻量定制：点阵 + 等高线 + 低亮度品红/赛场绿光束。
 * 纯装饰层，aria-hidden 且不拦截指针；减少动态效果时停止漂移动画。
 */
export function TopoBeamsBackground({ className }: TopoBeamsBackgroundProps) {
  const reducedMotion = useReducedMotion();
  return (
    <div
      aria-hidden="true"
      className={cn('tac-topo', className)}
      data-reduced-motion={reducedMotion ? 'true' : undefined}
    >
      <div className="tac-topo__beam tac-topo__beam--magenta" />
      <div className="tac-topo__beam tac-topo__beam--green" />
      <svg
        className="tac-topo__svg"
        viewBox="0 0 1200 800"
        preserveAspectRatio="xMidYMid slice"
        focusable="false"
      >
        {CONTOUR_GROUPS.map((group, groupIndex) =>
          Array.from({ length: group.rings }, (_, ring) => (
            <ellipse
              key={`${groupIndex}-${ring}`}
              className={cn('tac-topo__contour', group.soft && 'tac-topo__contour--soft')}
              cx={group.cx}
              cy={group.cy}
              rx={group.rx + ring * group.stepX}
              ry={group.ry + ring * group.stepY}
              transform={`rotate(${group.rotate} ${group.cx} ${group.cy})`}
            />
          )),
        )}
      </svg>
    </div>
  );
}
