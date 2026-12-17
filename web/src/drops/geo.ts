/** Distances on the globe, in metres. */

const R = 6_371_008.8;
const rad = (d: number) => (d * Math.PI) / 180;

export interface Point {
  readonly lat: number;
  readonly lng: number;
}

/** Great-circle distance in metres (haversine). */
export function distanceM(a: Point, b: Point): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function validLatLng(lat: unknown, lng: unknown): boolean {
  return typeof lat === "number" && typeof lng === "number" && Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
}

/** The mean of a few nearby points (fine for readings metres apart). */
export function centroid(points: readonly Point[]): Point {
  const n = points.length;
  return {lat: points.reduce((s, p) => s + p.lat, 0) / n, lng: points.reduce((s, p) => s + p.lng, 0) / n};
}

/** What is kept of a distance after 30 days: a coarse band. */
export function distanceBand(m: number): string {
  if (m <= 25) return "0-25m";
  if (m <= 100) return "25-100m";
  if (m <= 500) return "100-500m";
  if (m <= 5_000) return "500m-5km";
  if (m <= 50_000) return "5-50km";
  if (m <= 500_000) return "50-500km";
  return "500km+";
}

/** A coordinate rounded to about 100 m, for the team's claims map. */
export const coarse = (v: number) => Math.round(v * 1_000) / 1_000;
