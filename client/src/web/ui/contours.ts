type Point = readonly [x: number, y: number];
type Edge = 0 | 1 | 2 | 3;

const corners: readonly Point[] = [[0, 0], [1, 0], [1, 1], [0, 1]];
const edgePairs: readonly (readonly [Edge, Edge])[] = [[0, 1], [1, 2], [2, 3], [3, 0]];

export function terrainHeight(x: number, y: number, time: number): number {
  return (
    0.66 * Math.sin(1.65 * x + Math.sin(1.9 * y - time) * 0.85 + time) +
    0.51 * Math.cos(2.1 * y - 0.83 * x - time * 0.8) +
    0.28 * Math.sin(3.6 * x + 2.4 * y + time * 1.2) +
    0.15 * Math.cos(6.2 * y - 3.8 * x + time * 0.6)
  );
}

/** Trace one Marching Squares cell. Values and edges run clockwise from the top left. */
export function traceContourCell(
  path: Pick<CanvasRenderingContext2D, 'moveTo' | 'lineTo'>,
  values: readonly [number, number, number, number],
  level: number,
  x: number,
  y: number,
  step: number,
) {
  const crossings: Point[] = [];
  for (const [from, to] of edgePairs) {
    if ((values[from] >= level) === (values[to] >= level)) continue;
    const fraction = (level - values[from]) / (values[to] - values[from]);
    const [ax, ay] = corners[from];
    const [bx, by] = corners[to];
    crossings.push([x + (ax + (bx - ax) * fraction) * step, y + (ay + (by - ay) * fraction) * step]);
  }

  function segment(from: Point, to: Point) {
    path.moveTo(...from);
    path.lineTo(...to);
  }

  if (crossings.length === 2) {
    segment(crossings[0], crossings[1]);
  } else if (crossings.length === 4) {
    // The bilinear asymptotic decider pairs edges consistently through a saddle.
    const diagonal = (values[0] - level) * (values[2] - level) -
      (values[1] - level) * (values[3] - level);
    if (diagonal >= 0) {
      segment(crossings[0], crossings[1]);
      segment(crossings[2], crossings[3]);
    } else {
      segment(crossings[0], crossings[3]);
      segment(crossings[1], crossings[2]);
    }
  }
}
