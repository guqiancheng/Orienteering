// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TacticalCanvasField,
  TopoBeamsBackground,
  type TacticalCanvasVariant,
} from '../../src/web/ui';

function createMockContext() {
  return {
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    arc: vi.fn(),
    clip: vi.fn(),
    createRadialGradient: vi.fn(() => ({
      addColorStop: vi.fn(),
    })),
    fillRect: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    fillText: vi.fn(),
    setLineDash: vi.fn(),
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 1,
    font: '',
  };
}

function mockMatchMedia(matches: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn().mockImplementation((query: string) => ({
      matches,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
}

describe('TacticalCanvasField', () => {
  let mockCtx: ReturnType<typeof createMockContext>;
  let container: HTMLDivElement;
  let root: Root;
  let rafCallback: FrameRequestCallback | undefined;
  let rafSpy: ReturnType<typeof vi.fn>;
  let cancelRafSpy: ReturnType<typeof vi.fn>;
  let origDpr: PropertyDescriptor | undefined;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mockCtx = createMockContext();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      mockCtx as unknown as CanvasRenderingContext2D,
    );
    origDpr = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio');
    Object.defineProperty(window, 'devicePixelRatio', {
      configurable: true,
      value: 2.5,
    });
    mockMatchMedia(false);
    rafCallback = undefined;
    rafSpy = vi.fn((cb: FrameRequestCallback) => {
      rafCallback = cb;
      return 42;
    });
    cancelRafSpy = vi.fn();
    vi.stubGlobal('requestAnimationFrame', rafSpy);
    vi.stubGlobal('cancelAnimationFrame', cancelRafSpy);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (origDpr) {
      Object.defineProperty(window, 'devicePixelRatio', origDpr);
    }
  });

  it.each<TacticalCanvasVariant>(['nighto', 'terrain3d', 'compass', 'xray'])(
    'renders variant %s with DPR capped at 1.5 and aria-hidden',
    (variant) => {
      act(() => {
        root.render(<TacticalCanvasField variant={variant} />);
      });
      const canvas = container.querySelector('canvas');
      expect(canvas).not.toBeNull();
      expect(canvas?.getAttribute('aria-hidden')).toBe('true');
      expect(canvas?.getAttribute('data-canvas-variant')).toBe(variant);
      expect(canvas?.getAttribute('data-canvas-active')).toBe('true');
      expect(mockCtx.setTransform).toHaveBeenCalledWith(1.5, 0, 0, 1.5, 0, 0);
      expect(mockCtx.clearRect).toHaveBeenCalled();
      expect(rafSpy).toHaveBeenCalled();
    },
  );

  it('draws static first frame without starting rAF when paused', () => {
    act(() => {
      root.render(<TacticalCanvasField variant="nighto" paused />);
    });
    const canvas = container.querySelector('canvas');
    expect(canvas?.getAttribute('data-canvas-active')).toBe('false');
    expect(mockCtx.clearRect).toHaveBeenCalledTimes(1);
    expect(rafSpy).not.toHaveBeenCalled();
  });

  it('draws static first frame without starting rAF under prefers-reduced-motion', () => {
    mockMatchMedia(true);
    act(() => {
      root.render(<TacticalCanvasField variant="xray" />);
    });
    const canvas = container.querySelector('canvas');
    expect(canvas?.getAttribute('data-canvas-active')).toBe('false');
    expect(mockCtx.clearRect).toHaveBeenCalledTimes(1);
    expect(rafSpy).not.toHaveBeenCalled();
  });

  it('skips pointer drag on interactive controls and [data-no-canvas-drag] containers', () => {
    act(() => {
      root.render(
        <div>
          <TacticalCanvasField variant="nighto" />
          <button type="button" data-testid="btn">
            Click
          </button>
          <input data-testid="inp" />
          <div role="dialog" data-testid="dlg">
            Dialog
          </div>
          <div data-no-canvas-drag>
            <div data-testid="map-inner">Map</div>
          </div>
          <div data-testid="blank">Blank</div>
        </div>,
      );
    });

    const dispatchDown = (testId: string) => {
      const el = container.querySelector(`[data-testid="${testId}"]`);
      expect(el).not.toBeNull();
      const ev = new Event('pointerdown', { bubbles: true });
      Object.assign(ev, { clientX: 120, clientY: 160 });
      el?.dispatchEvent(ev);
    };

    for (const id of ['btn', 'inp', 'dlg', 'map-inner']) {
      mockCtx.setLineDash.mockClear();
      dispatchDown(id);
      rafCallback?.(16);
      expect(mockCtx.setLineDash).not.toHaveBeenCalledWith([6, 4]);
    }

    mockCtx.setLineDash.mockClear();
    dispatchDown('blank');
    rafCallback?.(32);
    expect(mockCtx.setLineDash).toHaveBeenCalledWith([6, 4]);
    expect(cancelRafSpy).not.toHaveBeenCalled();
  });

  it('keeps TopoBeamsBackground as a compatible wrapper', () => {
    act(() => {
      root.render(<TopoBeamsBackground paused />);
    });
    const canvas = container.querySelector('canvas');
    expect(canvas).not.toBeNull();
    expect(canvas?.getAttribute('data-canvas-variant')).toBe('terrain3d');
    expect(canvas?.getAttribute('data-canvas-active')).toBe('false');
  });

  it('rebuilds the 48-segment loupe path before stroking the xray outer ring', () => {
    act(() => {
      root.render(<TacticalCanvasField variant="xray" paused />);
    });
    // traceLoupePath is called twice: once before clip(), once after restore() before #c026d3 stroke()
    expect(mockCtx.closePath).toHaveBeenCalledTimes(2);
    expect(mockCtx.strokeStyle).toBe('#c026d3');
    const lastArcOrder = mockCtx.arc.mock.invocationCallOrder.at(-1) ?? 0;
    const lastCloseOrder = mockCtx.closePath.mock.invocationCallOrder.at(-1) ?? 0;
    const lastStrokeOrder = mockCtx.stroke.mock.invocationCallOrder.at(-1) ?? 0;
    expect(lastCloseOrder).toBeGreaterThan(lastArcOrder);
    expect(lastStrokeOrder).toBeGreaterThan(lastCloseOrder);
  });
});
