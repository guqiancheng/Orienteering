import { useEffect, useRef } from 'react';
import { cn } from './cn';
import { terrainHeight, traceContourCell } from './contours';
import { useTacticalReducedMotion } from './useTacticalReducedMotion';
import './web-ui.css';

export interface TopoBeamsBackgroundProps {
  className?: string;
  paused?: boolean;
}

const frameInterval = 1000 / 30;
const levelSpacing = 0.14;
const levelCount = 11;

export function TopoBeamsBackground({ className, paused = false }: TopoBeamsBackgroundProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const reducedMotion = useTacticalReducedMotion();

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;

    const styles = getComputedStyle(canvas);
    const majorColor = styles.getPropertyValue('--tactical-topo-line').trim() || 'rgba(16,185,129,.22)';
    const minorColor = styles.getPropertyValue('--tactical-topo-line-soft').trim() || 'rgba(148,226,213,.09)';
    let width = 0;
    let height = 0;
    let step = 10;
    let columns = 0;
    let rows = 0;
    let samples = new Float32Array(0);
    let frame = 0;
    let nextFrame = 0;
    let time = 0;

    function draw() {
      if (!ctx || width === 0 || height === 0) return;
      const span = Math.min(width, height);
      for (let row = 0; row < rows; row += 1) {
        for (let column = 0; column < columns; column += 1) {
          samples[row * columns + column] = terrainHeight(
            (column * step - width / 2) * 4 / span,
            (row * step - height / 2) * 4 / span,
            time * 0.24,
          );
        }
      }

      ctx.clearRect(0, 0, width, height);
      const levels = Array.from({ length: levelCount }, () => new Path2D());
      for (let row = 0; row < rows - 1; row += 1) {
        for (let column = 0; column < columns - 1; column += 1) {
          const index = row * columns + column;
          const values = [
            samples[index], samples[index + 1],
            samples[index + columns + 1], samples[index + columns],
          ] as const;
          const first = Math.max(0, Math.ceil(Math.min(...values) / levelSpacing) + 5);
          const last = Math.min(levelCount - 1, Math.floor(Math.max(...values) / levelSpacing) + 5);
          for (let level = first; level <= last; level += 1) {
            traceContourCell(levels[level], values, (level - 5) * levelSpacing, column * step, row * step, step);
          }
        }
      }
      levels.forEach((path, index) => {
        const major = index % 3 === 2;
        ctx.lineWidth = major ? 1.25 : 0.8;
        ctx.strokeStyle = major ? majorColor : minorColor;
        ctx.stroke(path);
      });

      const sweep = ((time * 0.08 + 0.48) % 1) * (width + height * 0.5);
      const radar = ctx.createLinearGradient(sweep - 140, 0, sweep + 85, 110);
      radar.addColorStop(0, 'transparent');
      radar.addColorStop(0.72, 'rgba(16,185,129,.075)');
      radar.addColorStop(1, 'transparent');
      ctx.fillStyle = radar;
      ctx.fillRect(0, 0, width, height);
    }

    function resize() {
      if (!canvas || !ctx) return;
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      step = Math.max(8, Math.ceil(Math.max(width, height) / 120));
      columns = Math.ceil(width / step) + 1;
      rows = Math.ceil(height / step) + 1;
      samples = new Float32Array(columns * rows);
      draw();
    }

    function tick(now: number) {
      if (now >= nextFrame - 1) {
        time += frameInterval / 1000;
        nextFrame = Math.max(now, nextFrame + frameInterval);
        draw();
      }
      frame = requestAnimationFrame(tick);
    }

    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    if (!reducedMotion && !paused) {
      nextFrame = performance.now() + frameInterval;
      frame = requestAnimationFrame(tick);
    }

    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [paused, reducedMotion]);

  return (
    <canvas
      ref={canvasRef}
      className={cn('tac-topo', className)}
      aria-hidden="true"
      tabIndex={-1}
    />
  );
}
