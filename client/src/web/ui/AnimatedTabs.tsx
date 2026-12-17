import { motion } from 'framer-motion';
import { useEffect, useRef, type ReactNode } from 'react';
import { useTacticalReducedMotion } from './useTacticalReducedMotion';
import './web-ui.css';

interface AnimatedTabsProps {
  label: string;
  activeIndex: number;
  count: number;
  children: ReactNode;
}

// Current page routes mount separate layouts. Retain the last position per navigation
// group so the incoming indicator can animate from the outgoing page's position.
const previousIndex = new Map<string, number>();

export function AnimatedTabs({ label, activeIndex, count, children }: AnimatedTabsProps) {
  const reducedMotion = useTacticalReducedMotion();
  const start = useRef(previousIndex.get(label) ?? activeIndex);

  useEffect(() => {
    if (activeIndex >= 0) previousIndex.set(label, activeIndex);
    else previousIndex.delete(label);
  }, [activeIndex, label]);

  return (
    <nav aria-label={label} className="tac-tabs" style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}>
      {activeIndex >= 0 && (
        <motion.span
          aria-hidden="true"
          className="tac-tabs__indicator"
          layoutId={reducedMotion ? undefined : label}
          style={{ width: `${100 / count}%` }}
          initial={reducedMotion ? false : { x: `${start.current * 100}%` }}
          animate={{ x: `${activeIndex * 100}%` }}
          transition={reducedMotion ? { duration: 0 } : { type: 'spring', stiffness: 380, damping: 30 }}
        />
      )}
      {children}
    </nav>
  );
}
