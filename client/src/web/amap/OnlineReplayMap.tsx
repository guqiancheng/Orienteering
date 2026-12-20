import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { SchematicFrame } from '../analysis/model';
import { loadAmap } from './loader';
import type { AmapMap } from './types';

type Coordinate = [number, number];

interface ReplayMap extends AmapMap {
  lngLatToContainer(point: Coordinate): { x: number; y: number };
}

export function OnlineReplayMap({ bounds, opacity, onFailure, renderOverlay }: {
  bounds: [Coordinate, Coordinate];
  opacity: number;
  onFailure: () => void;
  renderOverlay: (projection: SchematicFrame | null) => ReactNode;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [projection, setProjection] = useState<SchematicFrame | null>(null);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    let active = true;
    let map: ReplayMap | undefined;
    let animation = 0;
    const fail = () => { if (active) onFailure(); };
    const deadline = window.setTimeout(fail, 12000);
    const refresh = () => {
      if (!active || !map || animation) return;
      animation = requestAnimationFrame(() => {
        animation = 0;
        if (!active || !map) return;
        const current = map;
        setProjection({
          width: element.clientWidth, height: element.clientHeight,
          project: (lng, lat) => current.lngLatToContainer([lng, lat]),
        });
      });
    };
    window.addEventListener('offline', fail);
    void (async () => {
      if (!navigator.onLine) throw new Error('offline');
      const sdk = await loadAmap();
      if (!active) return;
      map = new sdk.Map(element, { viewMode: '2D', center: bounds[0], zoom: 16, rotateEnable: false }) as ReplayMap;
      const [sw, ne] = bounds;
      if (sdk.Bounds && (sw[0] !== ne[0] || sw[1] !== ne[1])) {
        map.setBounds?.(new sdk.Bounds(sw, ne), true, [28, 28, 28, 28]);
      }
      map.on('complete', () => { clearTimeout(deadline); refresh(); });
      map.on('mapmove', refresh);
      map.on('zoomchange', refresh);
      map.on('resize', refresh);
    })().catch(fail);
    return () => {
      active = false;
      clearTimeout(deadline);
      window.removeEventListener('offline', fail);
      cancelAnimationFrame(animation);
      map?.destroy();
    };
  }, [bounds, onFailure]);

  return <div className="relative">
    <div ref={host} className="absolute inset-x-0 top-0 h-[360px] rounded-xl" style={{ opacity }} />
    <div className="pointer-events-none relative">{renderOverlay(projection)}</div>
  </div>;
}
