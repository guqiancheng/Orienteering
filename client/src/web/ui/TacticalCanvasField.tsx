import { useEffect, useRef } from 'react';
import type { WebTheme } from '../theme';
import { cn } from './cn';
import { useTacticalReducedMotion } from './useTacticalReducedMotion';
import './web-ui.css';

export type TacticalCanvasVariant =
  | 'nighto'
  | 'terrain3d'
  | 'compass'
  | 'xray'
  | 'trails'
  | 'blueprint';

export interface TacticalCanvasFieldProps {
  variant?: TacticalCanvasVariant;
  className?: string;
  paused?: boolean;
  theme?: WebTheme;
}

const SKIP_INTERACTIVE_SELECTOR =
  'button, input, textarea, select, a, label, [role="dialog"], [role="listbox"], [role="option"], [data-no-canvas-drag]';

interface ControlPoint {
  code: string;
  x: number;
  y: number;
}

interface Ping {
  x: number;
  y: number;
  r: number;
  alpha: number;
}

interface Wave {
  x: number;
  y: number;
  r: number;
  amp: number;
  life: number;
}

interface DraftPoint {
  code: string;
  x: number;
  y: number;
}

function seedDraftRoute(width: number, height: number): DraftPoint[] {
  return [
    { code: 'S', x: width * 0.16, y: height * 0.68 },
    { code: '31', x: width * 0.34, y: height * 0.44 },
    { code: '32', x: width * 0.56, y: height * 0.72 },
    { code: '33', x: width * 0.72, y: height * 0.36 },
    { code: 'F', x: width * 0.86, y: height * 0.58 },
  ];
}

function seedControls(width: number, height: number): ControlPoint[] {
  const controls: ControlPoint[] = [];
  for (let i = 0; i < 10; i += 1) {
    controls.push({
      code: String(31 + i),
      x: (0.1 + ((i * 39) % 82) / 100) * width,
      y: (0.2 + ((i * 57) % 68) / 100) * height,
    });
  }
  return controls;
}

export function TacticalCanvasField({
  variant = 'terrain3d',
  className,
  paused = false,
  theme = 'dark',
}: TacticalCanvasFieldProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const reducedMotion = useTacticalReducedMotion();
  const inactive = paused || reducedMotion;

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;

    const isLight = theme === 'light';
    let width = canvas.clientWidth || window.innerWidth;
    let height = canvas.clientHeight || window.innerHeight;
    let controls = seedControls(width, height);
    let draftPts = seedDraftRoute(width, height);
    const pings: Ping[] = [];
    const waves: Wave[] = [];
    let yaw = 0.55;
    let pitch = 0.62;
    let frame = 0;
    let time = 0;
    const defaultLoupeR = isLight ? 120 : 110;

    const pointer = {
      x: width * 0.52,
      y: height * 0.5,
      px: width * 0.52,
      py: height * 0.5,
      vx: 0,
      vy: 0,
      down: false,
      ox: width * 0.52,
      oy: height * 0.5,
      loupeR: defaultLoupeR,
      targetLoupeR: defaultLoupeR,
    };

    function getLocalPoint(clientX: number, clientY: number) {
      if (!canvas) return { x: clientX, y: clientY };
      const rect = canvas.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) {
        return { x: clientX, y: clientY };
      }
      return {
        x: clientX - rect.left,
        y: clientY - rect.top,
      };
    }

    function drawNightO(t: number) {
      if (!ctx) return;
      const beamR = pointer.down ? 320 : 220;
      ctx.save();
      ctx.beginPath();
      ctx.arc(pointer.x, pointer.y, beamR, 0, Math.PI * 2);
      ctx.clip();

      const gradient = ctx.createRadialGradient(pointer.x, pointer.y, 10, pointer.x, pointer.y, beamR);
      if (isLight) {
        gradient.addColorStop(0, 'rgba(255, 77, 0, 0.20)');
        gradient.addColorStop(0.6, 'rgba(255, 77, 0, 0.06)');
        gradient.addColorStop(1, 'rgba(255, 77, 0, 0)');
      } else {
        gradient.addColorStop(0, pointer.down ? 'rgba(16,185,129,0.24)' : 'rgba(16,185,129,0.15)');
        gradient.addColorStop(0.6, 'rgba(16,185,129,0.05)');
        gradient.addColorStop(1, 'rgba(5,9,12,0)');
      }
      ctx.fillStyle = gradient;
      ctx.fillRect(pointer.x - beamR, pointer.y - beamR, beamR * 2, beamR * 2);

      for (let r = 0; r < 18; r += 1) {
        const y0 = (height / 17) * r;
        ctx.beginPath();
        for (let x = 0; x <= width; x += 28) {
          const y =
            y0 +
            Math.sin(x * 0.006 + r * 0.7) * 24 +
            Math.cos(x * 0.013 - r * 0.5 + t * 0.2) * 9;
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = isLight
          ? 'rgba(24, 24, 27, 0.09)'
          : r % 3 === 0
            ? 'rgba(52,211,153,0.42)'
            : 'rgba(148,226,213,0.18)';
        ctx.lineWidth = r % 3 === 0 ? 1.4 : 1;
        ctx.stroke();
      }

      for (const cp of controls) {
        const d = Math.hypot(cp.x - pointer.x, cp.y - pointer.y);
        if (d > beamR) continue;
        const glow = 1 - d / beamR;
        ctx.beginPath();
        ctx.arc(cp.x, cp.y, 10, 0, Math.PI * 2);
        ctx.strokeStyle = isLight
          ? `rgba(255, 77, 0, ${0.4 + glow * 0.6})`
          : `rgba(255, 90, 31, ${0.4 + glow * 0.6})`;
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.fillStyle = isLight
          ? `rgba(255, 77, 0, ${0.5 + glow * 0.5})`
          : `rgba(255, 90, 31, ${0.5 + glow * 0.5})`;
        ctx.beginPath();
        ctx.arc(cp.x, cp.y, 3, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = isLight
          ? `rgba(20, 20, 22, ${0.5 + glow * 0.5})`
          : `rgba(243,247,248,${0.5 + glow * 0.5})`;
        ctx.font = 'bold 11px ui-monospace, monospace';
        ctx.fillText(`#${cp.code}`, cp.x + 13, cp.y + 4);
      }
      ctx.restore();

      if (isLight) {
        // 亮色准星：以信号橙细环标示探照中心。
        ctx.beginPath();
        ctx.arc(pointer.x, pointer.y, 18, 0, Math.PI * 2);
        ctx.strokeStyle = '#ff4d00';
        ctx.lineWidth = 1.8;
        ctx.stroke();
      }

      if (pointer.down) {
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(pointer.ox, pointer.oy);
        ctx.lineTo(pointer.x, pointer.y);
        ctx.strokeStyle = isLight ? '#ff4d00' : '#ff5a1f';
        ctx.lineWidth = 1.8;
        ctx.setLineDash([6, 4]);
        ctx.stroke();
        ctx.restore();
      }

      for (let i = pings.length - 1; i >= 0; i -= 1) {
        const p = pings[i];
        p.r += 2.2;
        p.alpha *= 0.955;
        if (p.alpha < 0.02) {
          pings.splice(i, 1);
          continue;
        }
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        ctx.strokeStyle = isLight ? `rgba(255, 77, 0, ${p.alpha})` : `rgba(52,211,153,${p.alpha})`;
        ctx.lineWidth = 2;
        ctx.stroke();
      }
    }

    function drawTerrain(t: number) {
      if (!ctx) return;
      const cols = 34;
      const rows = 22;
      const scale = Math.max(width, height) * 0.048;
      const cx = width * 0.5;
      const cy = height * 0.54;
      const cosY = Math.cos(yaw);
      const sinY = Math.sin(yaw);

      for (let i = waves.length - 1; i >= 0; i -= 1) {
        waves[i].r += 6;
        waves[i].life *= 0.96;
        if (waves[i].life < 0.02) waves.splice(i, 1);
      }

      const pts: Array<Array<{ x: number; y: number; elev: number }>> = [];
      for (let r = 0; r < rows; r += 1) {
        const row: Array<{ x: number; y: number; elev: number }> = [];
        for (let c = 0; c < cols; c += 1) {
          const gx = c - (cols - 1) / 2;
          const gz = r - (rows - 1) / 2;
          let elev =
            Math.sin(gx * 0.35 + t * 0.55) * Math.cos(gz * 0.35 - t * 0.35) * 32 +
            Math.sin((gx + gz) * 0.22) * 18;
          const rx = gx * cosY - gz * sinY;
          const rz = gx * sinY + gz * cosY;
          const sx = cx + rx * scale * 1.15;
          const baseSy = cy + rz * scale * pitch;
          const pd = Math.hypot(sx - pointer.x, baseSy - pointer.y);
          if (pd < 185) {
            elev += Math.pow(1 - pd / 185, 2) * (pointer.down ? 72 : 34);
          }
          for (const w of waves) {
            const wd = Math.hypot(sx - w.x, baseSy - w.y);
            elev += Math.exp(-Math.pow((wd - w.r) / 36, 2)) * w.amp * w.life;
          }
          row.push({ x: sx, y: baseSy - elev, elev });
        }
        pts.push(row);
      }

      ctx.lineWidth = isLight ? 1.15 : 1.1;
      for (let r = 0; r < rows; r += 1) {
        for (let c = 0; c < cols - 1; c += 1) {
          const a = pts[r][c];
          const b = pts[r][c + 1];
          const h = Math.max(0, Math.min(1, (a.elev + 38) / 105));
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.strokeStyle = isLight
            ? 'rgba(24, 24, 27, 0.20)'
            : h > 0.66
              ? `rgba(255, 90, 31, ${0.22 + h * 0.52})`
              : `rgba(16, 185, 129, ${0.12 + h * 0.36})`;
          ctx.stroke();
        }
      }
      for (let c = 0; c < cols; c += 1) {
        for (let r = 0; r < rows - 1; r += 1) {
          const a = pts[r][c];
          const b = pts[r + 1][c];
          const h = Math.max(0, Math.min(1, (a.elev + 38) / 105));
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.strokeStyle = isLight
            ? 'rgba(24, 24, 27, 0.20)'
            : `rgba(148, 226, 213, ${0.08 + h * 0.2})`;
          ctx.stroke();
        }
      }
    }

    function drawCompass(t: number) {
      if (!ctx) return;
      const gap = 44;
      const len = 12;
      const influence = pointer.down ? 310 : 200;
      for (let y = gap * 0.5; y < height; y += gap) {
        for (let x = gap * 0.5; x < width; x += gap) {
          const dx = pointer.x - x;
          const dy = pointer.y - y;
          const dist = Math.hypot(dx, dy);
          let angle = -Math.PI / 2 + Math.sin(x * 0.01 + y * 0.01 + t * 0.8) * 0.1;
          let energy = 0;
          if (dist < influence) {
            energy = Math.pow(1 - dist / influence, 1.5);
            const target = Math.atan2(dy, dx) + (pointer.down ? Math.PI * 0.45 : 0);
            let diff = target - angle;
            while (diff > Math.PI) diff -= Math.PI * 2;
            while (diff < -Math.PI) diff += Math.PI * 2;
            angle += diff * energy;
          }
          const nx = Math.cos(angle) * len;
          const ny = Math.sin(angle) * len;
          const lightAlpha = 0.36 + energy * 0.6;
          ctx.beginPath();
          ctx.moveTo(x - nx * 0.65, y - ny * 0.65);
          ctx.lineTo(x, y);
          ctx.strokeStyle = isLight
            ? `rgba(24, 24, 27, ${0.26 * lightAlpha})`
            : `rgba(148, 226, 213, ${0.12 + energy * 0.25})`;
          ctx.lineWidth = 1.1;
          ctx.stroke();

          ctx.beginPath();
          ctx.moveTo(x, y);
          ctx.lineTo(x + nx, y + ny);
          ctx.strokeStyle = isLight
            ? `rgba(255, 77, 0, ${lightAlpha})`
            : energy > 0.22
              ? `rgba(255, 90, 31, ${0.4 + energy * 0.6})`
              : 'rgba(255, 90, 31, 0.26)';
          ctx.lineWidth = 1.2 + energy * 1.4;
          ctx.stroke();
        }
      }
    }

    function drawTrails(t: number) {
      if (!ctx) return;
      const ribbons = 6;
      for (let i = 0; i < ribbons; i += 1) {
        const yBase = (height / (ribbons + 1)) * (i + 1);
        const waveAt = (x: number) =>
          Math.sin(x * 0.007 + t * (0.45 + i * 0.08) + i * 1.3) * (22 + i * 3) +
          Math.cos(x * 0.014 - t * 0.3 + i) * 10;
        ctx.beginPath();
        for (let x = -20; x <= width + 20; x += 14) {
          const wave = waveAt(x);
          const dy = yBase + wave - pointer.y;
          const dx = x - pointer.x;
          const d = Math.hypot(dx, dy);
          const pull = d < 140 ? (1 - d / 140) * 14 * Math.sign(dy || 1) : 0;
          const y = yBase + wave + pull;
          if (x === -20) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        const isHero = i % 2 === 0;
        ctx.strokeStyle = isLight
          ? isHero
            ? 'rgba(230, 72, 0, 0.30)'
            : 'rgba(166, 38, 164, 0.20)'
          : isHero
            ? 'rgba(16, 185, 129, 0.34)'
            : 'rgba(192, 38, 211, 0.24)';
        ctx.lineWidth = isHero ? 1.8 : 1.1;
        ctx.stroke();

        const px = ((t * (55 + i * 11) + i * 130) % (width + 40)) - 20;
        const py = yBase + waveAt(px);
        ctx.beginPath();
        ctx.arc(px, py, 3.2, 0, Math.PI * 2);
        ctx.fillStyle = isLight ? '#e64800' : '#34d399';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(px, py, 8 + Math.sin(t * 3 + i) * 2.5, 0, Math.PI * 2);
        ctx.strokeStyle = isLight ? 'rgba(230, 72, 0, 0.32)' : 'rgba(52, 211, 153, 0.36)';
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
    }

    function drawBlueprint(t: number) {
      if (!ctx) return;
      const step = 36;
      ctx.lineWidth = 1;
      for (let x = 0; x < width; x += step) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
        ctx.strokeStyle = isLight
          ? x % (step * 4) === 0
            ? 'rgba(24, 24, 27, 0.12)'
            : 'rgba(24, 24, 27, 0.05)'
          : x % (step * 4) === 0
            ? 'rgba(148, 226, 213, 0.14)'
            : 'rgba(148, 226, 213, 0.05)';
        ctx.stroke();
      }
      for (let y = 0; y < height; y += step) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.strokeStyle = isLight
          ? y % (step * 4) === 0
            ? 'rgba(24, 24, 27, 0.12)'
            : 'rgba(24, 24, 27, 0.05)'
          : y % (step * 4) === 0
            ? 'rgba(148, 226, 213, 0.14)'
            : 'rgba(148, 226, 213, 0.05)';
        ctx.stroke();
      }

      ctx.beginPath();
      draftPts.forEach((p, idx) => {
        if (idx === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      });
      ctx.strokeStyle = isLight ? 'rgba(166, 38, 164, 0.35)' : 'rgba(192, 38, 211, 0.42)';
      ctx.lineWidth = 1.6;
      ctx.setLineDash([6, 5]);
      ctx.stroke();
      ctx.setLineDash([]);

      let nearest = draftPts[0];
      let minD = Infinity;
      for (const p of draftPts) {
        const d = Math.hypot(p.x - pointer.x, p.y - pointer.y);
        if (d < minD) {
          minD = d;
          nearest = p;
        }
      }
      if (nearest) {
        ctx.beginPath();
        ctx.moveTo(nearest.x, nearest.y);
        ctx.lineTo(pointer.x, pointer.y);
        ctx.strokeStyle = isLight ? 'rgba(230, 72, 0, 0.55)' : 'rgba(16, 185, 129, 0.65)';
        ctx.lineWidth = 1.4;
        ctx.setLineDash([4, 4]);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      ctx.strokeStyle = isLight ? 'rgba(230, 72, 0, 0.45)' : 'rgba(16, 185, 129, 0.55)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(pointer.x - 14, pointer.y);
      ctx.lineTo(pointer.x + 14, pointer.y);
      ctx.moveTo(pointer.x, pointer.y - 14);
      ctx.lineTo(pointer.x, pointer.y + 14);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(pointer.x, pointer.y, 9 + Math.sin(t * 3) * 2, 0, Math.PI * 2);
      ctx.stroke();

      for (const p of draftPts) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 11, 0, Math.PI * 2);
        ctx.strokeStyle = isLight ? 'rgba(166, 38, 164, 0.55)' : 'rgba(192, 38, 211, 0.62)';
        ctx.lineWidth = 1.6;
        ctx.stroke();
        ctx.fillStyle = isLight ? 'rgba(166, 38, 164, 0.72)' : 'rgba(243, 247, 248, 0.75)';
        ctx.font = 'bold 10px ui-monospace, monospace';
        ctx.fillText(p.code, p.x - (p.code.length > 1 ? 6 : 3), p.y + 3.5);
      }
    }

    function traceLoupePath(
      target: CanvasRenderingContext2D,
      cx: number,
      cy: number,
      radius: number,
      t: number,
      pressed: boolean,
    ) {
      target.beginPath();
      for (let i = 0; i <= 48; i += 1) {
        const a = (i / 48) * Math.PI * 2;
        const wob =
          Math.sin(a * 4 + t * 2.4) * (pressed ? 8 : 3) +
          Math.cos(a * 3 - t * 1.7) * 3;
        const px = cx + Math.cos(a) * (radius + wob);
        const py = cy + Math.sin(a) * (radius + wob);
        if (i === 0) target.moveTo(px, py);
        else target.lineTo(px, py);
      }
      target.closePath();
    }

    function drawXRay(t: number) {
      if (!ctx) return;
      pointer.loupeR += (pointer.targetLoupeR - pointer.loupeR) * 0.14;
      const radius = pointer.loupeR;

      ctx.strokeStyle = isLight ? 'rgba(24, 24, 27, 0.05)' : 'rgba(148, 226, 213, 0.05)';
      ctx.lineWidth = 1;
      for (let x = 0; x < width; x += 56) {
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
        ctx.stroke();
      }
      for (let y = 0; y < height; y += 56) {
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.stroke();
      }

      ctx.save();
      traceLoupePath(ctx, pointer.x, pointer.y, radius, t, pointer.down);
      ctx.clip();

      if (isLight) {
        // 瑞士图纸白 X-Ray「赤霞红图」：亮底原生显影，镜内为柔和赤霞光圈（无黑色反色块）。
        const halo = ctx.createRadialGradient(
          pointer.x,
          pointer.y,
          radius * 0.2,
          pointer.x,
          pointer.y,
          radius,
        );
        halo.addColorStop(0, 'rgba(253, 226, 222, 0.78)');
        halo.addColorStop(1, 'rgba(253, 226, 222, 0.28)');
        ctx.fillStyle = halo;
      } else {
        ctx.fillStyle = '#f4f1ea';
      }
      ctx.fillRect(
        pointer.x - radius - 20,
        pointer.y - radius - 20,
        (radius + 20) * 2,
        (radius + 20) * 2,
      );

      for (let r = 0; r < 22; r += 1) {
        const y0 = (height / 21) * r;
        ctx.beginPath();
        for (let x = 0; x <= width; x += 22) {
          const y =
            y0 +
            Math.sin(x * 0.008 + r * 0.65) * 24 +
            Math.cos(x * 0.015 - r * 0.8) * 11;
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        if (isLight) {
          ctx.strokeStyle = 'rgba(176, 46, 36, 0.34)';
          ctx.lineWidth = 1.25;
        } else {
          ctx.strokeStyle =
            r % 4 === 0 ? 'rgba(146, 64, 14, 0.42)' : 'rgba(146, 64, 14, 0.2)';
          ctx.lineWidth = r % 4 === 0 ? 1.4 : 0.9;
        }
        ctx.stroke();
      }

      ctx.beginPath();
      controls.forEach((cp, idx) => {
        if (idx === 0) ctx.moveTo(cp.x, cp.y);
        else ctx.lineTo(cp.x, cp.y);
      });
      if (isLight) {
        ctx.strokeStyle = '#d92d20';
        ctx.lineWidth = 2.6;
      } else {
        ctx.strokeStyle = '#a626a4';
        ctx.lineWidth = 2.2;
        ctx.setLineDash([6, 4]);
      }
      ctx.stroke();
      if (!isLight) ctx.setLineDash([]);

      for (const cp of controls) {
        ctx.beginPath();
        ctx.arc(cp.x, cp.y, 10, 0, Math.PI * 2);
        ctx.fillStyle = isLight ? 'rgba(253, 226, 222, 0.90)' : '#f4f1ea';
        ctx.fill();
        ctx.strokeStyle = isLight ? '#d92d20' : '#a626a4';
        ctx.lineWidth = isLight ? 2.6 : 2.2;
        ctx.stroke();
        ctx.fillStyle = isLight ? '#d92d20' : '#a626a4';
        ctx.font = 'bold 10px ui-monospace, monospace';
        ctx.fillText(cp.code, cp.x - 6, cp.y + 3.5);
      }

      ctx.restore();
      traceLoupePath(ctx, pointer.x, pointer.y, radius, t, pointer.down);
      if (isLight) {
        ctx.strokeStyle = 'rgba(217, 45, 32, 0.52)';
        ctx.lineWidth = 1.6;
      } else {
        ctx.strokeStyle = '#c026d3';
        ctx.lineWidth = 2;
      }
      ctx.stroke();

      if (isLight) {
        // 取景环内侧中心十字细刻度。
        ctx.strokeStyle = 'rgba(217, 45, 32, 0.52)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(pointer.x - 10, pointer.y);
        ctx.lineTo(pointer.x + 10, pointer.y);
        ctx.moveTo(pointer.x, pointer.y - 10);
        ctx.lineTo(pointer.x, pointer.y + 10);
        ctx.stroke();
      }
    }

    function draw(t: number) {
      if (!ctx || width <= 0 || height <= 0) return;
      ctx.clearRect(0, 0, width, height);
      if (variant === 'nighto') drawNightO(t);
      else if (variant === 'terrain3d') drawTerrain(t);
      else if (variant === 'compass') drawCompass(t);
      else if (variant === 'trails') drawTrails(t);
      else if (variant === 'blueprint') drawBlueprint(t);
      else drawXRay(t);
    }

    function resize() {
      if (!canvas || !ctx) return;
      width = canvas.clientWidth || window.innerWidth;
      height = canvas.clientHeight || window.innerHeight;
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      controls = seedControls(width, height);
      draftPts = seedDraftRoute(width, height);
      draw(time);
    }

    function onPointerDown(e: PointerEvent) {
      if (e.target instanceof Element && e.target.closest(SKIP_INTERACTIVE_SELECTOR)) {
        return;
      }
      const pt = getLocalPoint(e.clientX, e.clientY);
      pointer.down = true;
      pointer.ox = pointer.x = pointer.px = pt.x;
      pointer.oy = pointer.y = pointer.py = pt.y;
      if (variant === 'terrain3d') {
        waves.push({ x: pt.x, y: pt.y, r: 10, amp: 28, life: 1 });
      }
      if (variant === 'xray') {
        pointer.targetLoupeR = isLight ? 220 : 230;
      }
    }

    function onPointerMove(e: PointerEvent) {
      const pt = getLocalPoint(e.clientX, e.clientY);
      pointer.px = pointer.x;
      pointer.py = pointer.y;
      pointer.x = pt.x;
      pointer.y = pt.y;
      pointer.vx = pointer.x - pointer.px;
      pointer.vy = pointer.y - pointer.py;

      if (pointer.down && variant === 'terrain3d') {
        yaw += pointer.vx * 0.004;
        pitch = Math.max(0.35, Math.min(1.0, pitch + pointer.vy * 0.003));
      }
    }

    function onPointerUp(e: PointerEvent) {
      if (!pointer.down) return;
      pointer.down = false;
      const pt = getLocalPoint(e.clientX, e.clientY);
      if (variant === 'nighto') {
        pings.push({ x: pt.x, y: pt.y, r: 8, alpha: 1 });
      } else if (variant === 'xray') {
        pointer.targetLoupeR = isLight ? 120 : 110;
      }
    }

    function tick() {
      time += 0.016;
      draw(time);
      frame = requestAnimationFrame(tick);
    }

    resize();
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
    observer?.observe(canvas);
    window.addEventListener('resize', resize);

    if (!inactive) {
      window.addEventListener('pointerdown', onPointerDown);
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerUp);
      frame = requestAnimationFrame(tick);
    }

    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', resize);
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      cancelAnimationFrame(frame);
    };
  }, [variant, inactive, theme]);

  return (
    <canvas
      ref={canvasRef}
      data-canvas-variant={variant}
      data-canvas-theme={theme}
      data-canvas-active={inactive ? 'false' : 'true'}
      className={cn('tac-topo', className)}
      aria-hidden="true"
      tabIndex={-1}
    />
  );
}
