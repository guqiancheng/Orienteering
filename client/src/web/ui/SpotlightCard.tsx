import * as React from 'react';
import { motion, useMotionTemplate, useMotionValue, useReducedMotion } from 'framer-motion';
import { cn } from './cn';
import './web-ui.css';

export interface SpotlightCardProps extends React.HTMLAttributes<HTMLDivElement> {
  /** 光标聚光颜色，默认使用 Web 战术品红微光 Token。 */
  spotlightColor?: string;
  /** 是否渲染悬停/聚焦微光与边框提亮，默认 true。 */
  interactive?: boolean;
}

/**
 * Aceternity UI Spotlight Card 的源码级轻量定制：
 * 使用 motion value 直接驱动径向渐变，不触发 React 重渲染；装饰层对辅助技术隐藏。
 * prefers-reduced-motion 下关闭光标跟踪，仅保留静态卡片表面。
 */
export const SpotlightCard = React.forwardRef<HTMLDivElement, SpotlightCardProps>(
  function SpotlightCard(
    {
      className,
      children,
      spotlightColor = 'var(--tactical-glow, rgba(217, 70, 239, 0.18))',
      interactive = true,
      onMouseMove,
      ...props
    },
    ref,
  ) {
    const reducedMotion = useReducedMotion();
    const mouseX = useMotionValue(0);
    const mouseY = useMotionValue(0);
    const background = useMotionTemplate`radial-gradient(320px circle at ${mouseX}px ${mouseY}px, ${spotlightColor}, transparent 72%)`;

    const handleMouseMove = (event: React.MouseEvent<HTMLDivElement>) => {
      onMouseMove?.(event);
      if (reducedMotion) return;
      const rect = event.currentTarget.getBoundingClientRect();
      mouseX.set(event.clientX - rect.left);
      mouseY.set(event.clientY - rect.top);
    };

    return (
      <div
        ref={ref}
        className={cn('tac-spotlight', interactive && 'tac-spotlight--interactive', className)}
        onMouseMove={handleMouseMove}
        {...props}
      >
        {interactive ? (
          <motion.div
            aria-hidden="true"
            className="tac-spotlight__glow"
            style={reducedMotion ? undefined : { background }}
          />
        ) : null}
        <div className="tac-spotlight__content">{children}</div>
      </div>
    );
  },
);
