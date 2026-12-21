// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TacticalCanvasField,
  TopoBeamsBackground,
  type TacticalCanvasVariant,
} from '../../src/web/ui';
import {
  WEB_THEME_STORAGE_KEY,
  applyWebTheme,
  parseWebTheme,
  useWebTheme,
} from '../../src/web/theme';

function createMockContext() {
  const radialStops: Array<[number, string]> = [];
  const strokeStyles: string[] = [];
  const lineWidths: number[] = [];
  const rectFills: string[] = [];
  const ctx = {
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    arc: vi.fn(),
    clip: vi.fn(),
    createRadialGradient: vi.fn(() => ({
      addColorStop: vi.fn((offset: number, color: string) => {
        radialStops.push([offset, color]);
      }),
    })),
    fillRect: vi.fn(() => {
      rectFills.push(ctx.fillStyle);
    }),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(() => {
      strokeStyles.push(ctx.strokeStyle);
      lineWidths.push(ctx.lineWidth);
    }),
    fill: vi.fn(),
    fillText: vi.fn(),
    setLineDash: vi.fn(),
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 1,
    font: '',
    radialStops,
    strokeStyles,
    lineWidths,
    rectFills,
  };
  return ctx;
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

  it.each<TacticalCanvasVariant>([
    'nighto',
    'terrain3d',
    'compass',
    'xray',
    'trails',
    'blueprint',
  ])(
    'renders variant %s with DPR capped at 1.5 and aria-hidden',
    (variant) => {
      act(() => {
        root.render(<TacticalCanvasField variant={variant} />);
      });
      const canvas = container.querySelector('canvas');
      expect(canvas).not.toBeNull();
      expect(canvas?.getAttribute('aria-hidden')).toBe('true');
      expect(canvas?.getAttribute('data-canvas-variant')).toBe(variant);
      expect(canvas?.getAttribute('data-canvas-theme')).toBe('dark');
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

  it('keeps dark xray paper-white loupe unchanged by default', () => {
    act(() => {
      root.render(<TacticalCanvasField variant="xray" paused />);
    });
    expect(mockCtx.rectFills).toContain('#f4f1ea');
    expect(mockCtx.strokeStyles).toContain('#a626a4');
    expect(mockCtx.strokeStyles).toContain('#c026d3');
  });

  it('renders light xray as rose-red native reveal without a dark inversion block', () => {
    act(() => {
      root.render(<TacticalCanvasField variant="xray" theme="light" paused />);
    });
    const canvas = container.querySelector('canvas');
    expect(canvas?.getAttribute('data-canvas-theme')).toBe('light');
    expect(mockCtx.createRadialGradient).toHaveBeenCalledWith(
      expect.any(Number),
      expect.any(Number),
      24,
      expect.any(Number),
      expect.any(Number),
      120,
    );
    expect(mockCtx.radialStops).toContainEqual([0, 'rgba(253, 226, 222, 0.78)']);
    expect(mockCtx.radialStops).toContainEqual([1, 'rgba(253, 226, 222, 0.28)']);
    expect(mockCtx.rectFills).not.toContain('#f4f1ea');
    expect(mockCtx.strokeStyles).toContain('rgba(176, 46, 36, 0.34)');
    expect(mockCtx.strokeStyles).toContain('#d92d20');
    expect(mockCtx.strokeStyles).toContain('rgba(217, 45, 32, 0.52)');
    expect(mockCtx.lineWidths).toContain(1.25);
    expect(mockCtx.lineWidths).toContain(2.6);
    expect(mockCtx.lineWidths).toContain(1.6);
  });

  it('renders light compass with signal orange needle, charcoal tail and 0.36 base opacity', () => {
    act(() => {
      root.render(<TacticalCanvasField variant="compass" theme="light" paused />);
    });
    expect(mockCtx.strokeStyles).toContain('rgba(255, 77, 0, 0.36)');
    expect(
      mockCtx.strokeStyles.some((style) => style.startsWith('rgba(24, 24, 27, 0.09')),
    ).toBe(true);
  });

  it('renders light terrain3d with charcoal grid at 1.15 line width', () => {
    act(() => {
      root.render(<TacticalCanvasField variant="terrain3d" theme="light" paused />);
    });
    expect(mockCtx.strokeStyles.length).toBeGreaterThan(0);
    expect(mockCtx.strokeStyles.every((style) => style === 'rgba(24, 24, 27, 0.20)')).toBe(true);
    expect(mockCtx.lineWidths.every((width) => width === 1.15)).toBe(true);
  });

  it('expands terrain3d grid density to 34x22 for full-viewport coverage', () => {
    act(() => {
      root.render(<TacticalCanvasField variant="terrain3d" paused />);
    });
    expect(mockCtx.stroke.mock.calls.length).toBeGreaterThanOrEqual(22 * 33 + 34 * 21);
  });

  it('renders trails with flowing ribbons and dual-theme palette', () => {
    act(() => {
      root.render(<TacticalCanvasField variant="trails" paused />);
    });
    expect(mockCtx.strokeStyles).toContain('rgba(16, 185, 129, 0.34)');
    expect(mockCtx.strokeStyles).toContain('rgba(192, 38, 211, 0.24)');
    expect(mockCtx.strokeStyles).toContain('rgba(52, 211, 153, 0.36)');
    expect(mockCtx.lineWidths).toContain(1.8);
  });

  it('renders light trails with signal orange and IOF purple ribbons', () => {
    act(() => {
      root.render(<TacticalCanvasField variant="trails" theme="light" paused />);
    });
    expect(mockCtx.strokeStyles).toContain('rgba(230, 72, 0, 0.30)');
    expect(mockCtx.strokeStyles).toContain('rgba(166, 38, 164, 0.20)');
    expect(mockCtx.strokeStyles).toContain('rgba(230, 72, 0, 0.32)');
  });

  it('renders blueprint with survey grid, dashed draft route and pointer crosshair', () => {
    act(() => {
      root.render(<TacticalCanvasField variant="blueprint" paused />);
    });
    expect(mockCtx.strokeStyles).toContain('rgba(148, 226, 213, 0.14)');
    expect(mockCtx.strokeStyles).toContain('rgba(192, 38, 211, 0.42)');
    expect(mockCtx.strokeStyles).toContain('rgba(16, 185, 129, 0.65)');
    expect(mockCtx.strokeStyles).toContain('rgba(16, 185, 129, 0.55)');
    expect(mockCtx.setLineDash).toHaveBeenCalledWith([6, 5]);
    expect(mockCtx.setLineDash).toHaveBeenCalledWith([4, 4]);
  });

  it('renders light blueprint with charcoal grid and signal orange crosshair', () => {
    act(() => {
      root.render(<TacticalCanvasField variant="blueprint" theme="light" paused />);
    });
    expect(mockCtx.strokeStyles).toContain('rgba(24, 24, 27, 0.12)');
    expect(mockCtx.strokeStyles).toContain('rgba(166, 38, 164, 0.35)');
    expect(mockCtx.strokeStyles).toContain('rgba(230, 72, 0, 0.55)');
    expect(mockCtx.strokeStyles).toContain('rgba(230, 72, 0, 0.45)');
  });

  it('renders light nighto with charcoal grid, signal beam and signal orange crosshair', () => {
    act(() => {
      root.render(<TacticalCanvasField variant="nighto" theme="light" paused />);
    });
    expect(mockCtx.strokeStyles).toContain('rgba(24, 24, 27, 0.09)');
    expect(mockCtx.strokeStyles).toContain('#ff4d00');
    expect(mockCtx.radialStops).toContainEqual([0, 'rgba(255, 77, 0, 0.20)']);
  });
});

describe('web theme state', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    applyWebTheme('dark');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    window.localStorage.clear();
  });

  it('parses stored values and defaults to dark', () => {
    expect(parseWebTheme(null)).toBe('dark');
    expect(parseWebTheme('dark')).toBe('dark');
    expect(parseWebTheme('light')).toBe('light');
    expect(parseWebTheme('unknown')).toBe('dark');
  });

  it('syncs theme to localStorage and html data-web-theme', () => {
    function Probe() {
      const { theme, toggleTheme } = useWebTheme();
      return (
        <button type="button" onClick={toggleTheme}>
          {theme}
        </button>
      );
    }

    act(() => {
      root.render(<Probe />);
    });
    expect(document.documentElement.dataset.webTheme).toBe('dark');
    const button = container.querySelector('button');
    expect(button?.textContent).toBe('dark');

    act(() => {
      button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(window.localStorage.getItem(WEB_THEME_STORAGE_KEY)).toBe('light');
    expect(document.documentElement.dataset.webTheme).toBe('light');
    expect(button?.textContent).toBe('light');

    act(() => {
      button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(window.localStorage.getItem(WEB_THEME_STORAGE_KEY)).toBe('dark');
    expect(document.documentElement.dataset.webTheme).toBe('dark');
  });
});
