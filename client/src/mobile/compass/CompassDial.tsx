import { useMemo, type ReactElement } from 'react';
import { shortestDiff } from './math';

export interface CompassDialProps {
  /** SVG viewBox size; >= 200 renders the large fullscreen dial. */
  size: number;
  /** Continuous accumulated angle; never feed a normalized 0..359 value here. */
  displayAngle: number;
  shownHeading: number | null;
  shownLock: number | null;
  reliable: boolean;
  ariaLabel: string;
  className?: string;
}

interface Tick {
  key: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  stroke: string;
  strokeWidth: number;
}

interface DialLabel {
  key: string;
  x: number;
  y: number;
  text: string;
  fill: string;
  fontSize: number;
  rotate: number;
}

const ALIGN_COLOR = '#16A34A';
const CORRECT_COLOR = '#EA580C';
const PAUSED_COLOR = '#94A3B8';

function polar(cx: number, cy: number, radius: number, angleDeg: number): [number, number] {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return [cx + Math.cos(rad) * radius, cy + Math.sin(rad) * radius];
}

/**
 * SVG compass dial. The whole dial rotates by the continuous `displayAngle`
 * (counter-clockwise), so the N mark always points at the current north
 * reference and the fixed red marker at the top stays the phone's forward
 * direction.
 */
export default function CompassDial({
  size,
  displayAngle,
  shownHeading,
  shownLock,
  reliable,
  ariaLabel,
  className = '',
}: CompassDialProps) {
  const isLarge = size >= 200;
  const cx = size / 2;
  const cy = size / 2;
  const radius = size * 0.44;

  const ticks = useMemo<Tick[]>(() => {
    const items: Tick[] = [];
    for (let angle = 0; angle < 360; angle += 5) {
      const isMajor = angle % 30 === 0;
      const isMid = angle % 15 === 0 && !isMajor;
      const length = isMajor ? (isLarge ? 11 : 7) : isMid ? (isLarge ? 7 : 5) : isLarge ? 4 : 3;
      const [x1, y1] = polar(cx, cy, radius, angle);
      const [x2, y2] = polar(cx, cy, radius - length, angle);
      items.push({
        key: angle,
        x1,
        y1,
        x2,
        y2,
        stroke:
          angle === 0
            ? 'var(--mobile-danger, #DC2626)'
            : isMajor
              ? 'var(--mobile-ink, #172E2A)'
              : 'var(--mobile-muted, #94A3B8)',
        strokeWidth: angle === 0 ? 2.5 : isMajor ? 1.6 : 1,
      });
    }
    return items;
  }, [cx, cy, radius, isLarge]);

  const labels = useMemo<DialLabel[]>(() => {
    const labelRadius = radius - (isLarge ? 24 : 17);
    const defs = [
      { angle: 0, text: 'N', fill: 'var(--mobile-danger, #DC2626)', fontSize: isLarge ? 18 : 14 },
      { angle: 90, text: 'E', fill: 'var(--mobile-ink, #172E2A)', fontSize: isLarge ? 14 : 12 },
      { angle: 180, text: 'S', fill: 'var(--mobile-ink, #172E2A)', fontSize: isLarge ? 14 : 12 },
      { angle: 270, text: 'W', fill: 'var(--mobile-ink, #172E2A)', fontSize: isLarge ? 14 : 12 },
    ];
    return defs.map((item) => {
      const [x, y] = polar(cx, cy, labelRadius, item.angle);
      return {
        key: item.text,
        x,
        y,
        text: item.text,
        fill: item.fill,
        fontSize: item.fontSize,
        rotate: item.angle,
      };
    });
  }, [cx, cy, radius, isLarge]);

  const needleLength = isLarge ? 46 : 28;
  const needleWidth = isLarge ? 8 : 6;

  let lockMarker: ReactElement | null = null;
  if (shownLock !== null) {
    const [lx, ly] = polar(cx, cy, radius + 3, shownLock);
    const diff =
      shownHeading === null ? Number.NaN : Math.abs(shortestDiff(shownHeading, shownLock));
    const lockColor = !reliable
      ? PAUSED_COLOR
      : Number.isFinite(diff) && diff <= 10
        ? ALIGN_COLOR
        : CORRECT_COLOR;
    lockMarker = (
      <g data-testid="compass-lock-marker">
        <line
          x1={cx}
          y1={cy}
          x2={lx}
          y2={ly}
          stroke={lockColor}
          strokeWidth={isLarge ? 3.5 : 2.5}
          strokeDasharray="5,3"
        />
        <circle
          cx={lx}
          cy={ly}
          r={isLarge ? 6 : 4.5}
          fill={lockColor}
          stroke="#FFFFFF"
          strokeWidth={1.5}
        />
      </g>
    );
  }

  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label={ariaLabel}
      className={className}
      style={{
        transform: `rotate(${-displayAngle}deg)`,
        transition: 'transform 90ms linear',
      }}
    >
      <circle
        cx={cx}
        cy={cy}
        r={radius + 2}
        fill="var(--mobile-surface, #FFFFFF)"
        stroke="var(--mobile-divider, #C8D3C9)"
        strokeWidth={2}
      />
      {ticks.map((tick) => (
        <line
          key={tick.key}
          x1={tick.x1}
          y1={tick.y1}
          x2={tick.x2}
          y2={tick.y2}
          stroke={tick.stroke}
          strokeWidth={tick.strokeWidth}
        />
      ))}
      {labels.map((label) => (
        <text
          key={label.key}
          x={label.x}
          y={label.y}
          fill={label.fill}
          fontSize={label.fontSize}
          fontWeight={800}
          textAnchor="middle"
          dominantBaseline="central"
          transform={`rotate(${label.rotate}, ${label.x}, ${label.y})`}
        >
          {label.text}
        </text>
      ))}
      {lockMarker}
      <polygon
        points={`${cx},${cy - needleLength} ${cx + needleWidth},${cy} ${cx - needleWidth},${cy}`}
        fill="var(--mobile-danger, #DC2626)"
      />
      <polygon
        points={`${cx},${cy + needleLength * 0.75} ${cx + needleWidth},${cy} ${cx - needleWidth},${cy}`}
        fill="var(--mobile-muted, #94A3B8)"
      />
      <circle cx={cx} cy={cy} r={isLarge ? 5 : 4} fill="var(--mobile-ink, #172E2A)" />
    </svg>
  );
}
