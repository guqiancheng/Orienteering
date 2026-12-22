import { motion, type HTMLMotionProps } from 'framer-motion';
import { cn } from './cn';
import { useTacticalReducedMotion } from './useTacticalReducedMotion';

const group = {
  hidden: {},
  visible: { transition: { staggerChildren: 0.055 } },
};
const item = {
  hidden: { opacity: 0, y: 10 },
  visible: { opacity: 1, y: 0, transition: { duration: 0.28, ease: 'easeOut' as const } },
};

type LayoutProps = Pick<HTMLMotionProps<'div'>, 'id' | 'className' | 'children' | 'aria-label'>;
type GroupProps = LayoutProps & { as?: 'div' | 'ul' | 'ol' };

export function MotionGrid({ as = 'div', ...props }: GroupProps) {
  const reducedMotion = useTacticalReducedMotion();
  const Element = motion[as];
  return <Element {...props} variants={group} initial={reducedMotion ? false : 'hidden'} animate="visible" />;
}

type ItemProps = LayoutProps & { as?: 'div' | 'li' };

export function MotionGridItem({ as = 'div', className, ...props }: ItemProps) {
  const reducedMotion = useTacticalReducedMotion();
  const Element = motion[as];
  return <Element {...props} className={cn('min-w-0', className)} variants={reducedMotion ? undefined : item} />;
}
