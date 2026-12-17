import * as React from 'react';
import { motion, useMotionTemplate, useMotionValue, type HTMLMotionProps } from 'framer-motion';
import { cn } from './cn';
import { useTacticalReducedMotion } from './useTacticalReducedMotion';
import './web-ui.css';

export interface SpotlightCardProps extends Omit<HTMLMotionProps<'div'>, 'children'> {
  children?: React.ReactNode;
  spotlightColor?: string;
  /** Disable the spotlight and physical feedback for forms and canvas surfaces. */
  interactive?: boolean;
}

export const SpotlightCard = React.forwardRef<HTMLDivElement, SpotlightCardProps>(
  function SpotlightCard(
    {
      className,
      children,
      spotlightColor = 'var(--tactical-glow, rgba(16, 185, 129, 0.14))',
      interactive = true,
      onMouseMove,
      ...props
    },
    ref,
  ) {
    const reducedMotion = useTacticalReducedMotion();
    const animated = interactive && !reducedMotion;
    const mouseX = useMotionValue(0);
    const mouseY = useMotionValue(0);
    const background = useMotionTemplate`radial-gradient(320px circle at ${mouseX}px ${mouseY}px, ${spotlightColor}, transparent 72%)`;

    const handleMouseMove = (event: React.MouseEvent<HTMLDivElement>) => {
      onMouseMove?.(event);
      if (!animated) return;
      const rect = event.currentTarget.getBoundingClientRect();
      mouseX.set(event.clientX - rect.left);
      mouseY.set(event.clientY - rect.top);
    };

    return (
      <motion.div
        ref={ref}
        className={cn('tac-spotlight', interactive && 'tac-spotlight--interactive', className)}
        onMouseMove={animated ? handleMouseMove : onMouseMove}
        tabIndex={animated ? -1 : undefined}
        {...props}
        whileHover={animated ? { y: -4, scale: 1.006 } : undefined}
        whileTap={animated ? { scale: 0.996 } : undefined}
        transition={{ type: 'spring', stiffness: 380, damping: 30 }}
      >
        {animated ? (
          <motion.div aria-hidden="true" className="tac-spotlight__glow" style={{ background }} />
        ) : null}
        <div className="tac-spotlight__content">{children}</div>
      </motion.div>
    );
  },
);
