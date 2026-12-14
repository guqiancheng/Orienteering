/**
 * Client-side great-circle distance for the live course total.
 *
 * Course points are GCJ-02, so a local offset behaves as a near-constant
 * translation and Haversine on GCJ-02 points differs from the authoritative
 * backend value by far less than 0.1% (TECH_PLAN 4.1).  The backend recomputes
 * the authoritative distance when the course is saved.
 */

export const EARTH_RADIUS_M = 6_371_008.8;

/** `[longitude, latitude]` in degrees, GCJ-02 for course points. */
export type LngLat = readonly [number, number];

const toRadians = (degrees: number): number => (degrees * Math.PI) / 180;

/** Great-circle distance in metres. */
export function haversineM(a: LngLat, b: LngLat): number {
  const [lng1, lat1] = a;
  const [lng2, lat2] = b;
  const phi1 = toRadians(lat1);
  const phi2 = toRadians(lat2);
  const dPhi = phi2 - phi1;
  const dLambda = toRadians(lng2 - lng1);

  const h =
    Math.sin(dPhi / 2) ** 2 +
    Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLambda / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Sum consecutive legs of an ordered route; fewer than two points yields 0. */
export function routeDistanceM(points: readonly LngLat[]): number {
  let total = 0;
  for (let i = 0; i + 1 < points.length; i += 1) {
    total += haversineM(points[i], points[i + 1]);
  }
  return total;
}
