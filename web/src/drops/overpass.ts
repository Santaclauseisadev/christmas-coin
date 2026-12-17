/**
 * Picking a sleigh drop's spot: a safe public place from OpenStreetMap (through the Overpass API) in
 * the ring between the settings' nearest and farthest distance from the person.
 *
 *   allowed:      parks, squares, pedestrian streets and plazas, the edge of a playground, public
 *                 gardens;
 *   not allowed:  anything private (access=private/no), indoor or a building, and any spot on or
 *                 next to water, a motorway or trunk road, a railway line, or a military area.
 *
 * One of the candidates is picked at random: an area's centre (or a point on its edge for a
 * playground), the middle of a pedestrian street, or a square's node.
 *
 * The answer for an area (a grid cell of about 1 km) is cached for a while, so a busy town asks
 * Overpass once, and the query covers every origin in the cell. The Overpass endpoint comes from
 * `XMAS_OVERPASS_URL` (the public overpass-api.de instance by default). Only the rounded cell is sent,
 * never a person's own position.
 */
import {distanceM, type Point} from "./geo";

export const DEFAULT_OVERPASS_URL = "https://overpass-api.de/api/interpreter";
export const overpassUrl = (env: Readonly<Record<string, string | undefined>> = process.env): string => env.XMAS_OVERPASS_URL?.trim() || DEFAULT_OVERPASS_URL;

/** Grid cell size in degrees of latitude (about 1.1 km), and how long an answer is reused. */
const CELL_DEG = 0.01;
export const CACHE_MS = 6 * 3_600_000;
/** How close to a road, railway, water or military area a spot may be. */
export const HAZARD_LINE_M = 60;
export const HAZARD_AREA_M = 25;

export interface OsmElement {
  readonly type: "node" | "way" | "relation";
  readonly id: number;
  readonly lat?: number;
  readonly lon?: number;
  readonly center?: {lat: number; lon: number};
  readonly geometry?: readonly ({lat: number; lon: number} | null)[];
  readonly tags?: Readonly<Record<string, string>>;
}

export interface Candidate extends Point {
  readonly kind: string;
  readonly osm: string;
}

/** The cell an origin falls in, and the query centre and radius that cover every origin in it. */
export function cellOf(origin: Point, maxDistanceM: number): {key: string; center: Point; radiusM: number} {
  const latCell = Math.floor(origin.lat / CELL_DEG);
  const lngStep = CELL_DEG / Math.max(0.2, Math.cos((origin.lat * Math.PI) / 180));
  const lngCell = Math.floor(origin.lng / lngStep);
  const center = {lat: (latCell + 0.5) * CELL_DEG, lng: (lngCell + 0.5) * lngStep};
  // Half the cell's diagonal is at most about 800 m.
  return {key: `${latCell}:${lngCell}:${maxDistanceM}`, center, radiusM: Math.round(maxDistanceM + 800)};
}

/** The Overpass QL for the candidates and the hazards around a point. */
export function buildQuery(center: Point, radiusM: number): string {
  const a = `(around:${radiusM},${center.lat.toFixed(5)},${center.lng.toFixed(5)})`;
  const notPrivate = `["access"!~"^(private|no)$"]`;
  return `[out:json][timeout:25];
is_in(${center.lat.toFixed(5)},${center.lng.toFixed(5)})->.here;
area.here["ISO3166-1"]["admin_level"="2"];
out tags;
(
  way["leisure"="park"]${notPrivate}${a};
  way["leisure"="garden"]${notPrivate}${a};
  way["place"="square"]${notPrivate}${a};
  node["place"="square"]${a};
  way["highway"="pedestrian"]${notPrivate}${a};
  way["leisure"="playground"]${notPrivate}${a};
  way["natural"="water"]${a};
  way["waterway"~"^(river|canal|stream)$"]${a};
  way["highway"~"^(motorway|motorway_link|trunk|trunk_link)$"]${a};
  way["railway"~"^(rail|light_rail|subway|narrow_gauge|tram)$"]${a};
  way["landuse"="military"]${a};
  way["military"]${a};
);
out tags geom;
relation["leisure"="park"]${notPrivate}${a};
out tags center;`;
}

type Kind = "park" | "garden" | "square" | "pedestrian" | "playground";

function kindOf(t: Readonly<Record<string, string>>): Kind | null {
  if (t.leisure === "park") return "park";
  if (t.leisure === "garden") return t.access === "yes" || t.garden_type === "community" || t.access === undefined ? "garden" : null;
  if (t.place === "square") return "square";
  if (t.highway === "pedestrian") return "pedestrian";
  if (t.leisure === "playground") return "playground";
  return null;
}

/** Things that rule out a candidate's own tags. */
function unsafeTags(t: Readonly<Record<string, string>>): boolean {
  if (t.access === "private" || t.access === "no" || t.access === "customers") return true;
  if (t.building !== undefined || t.indoor !== undefined || t.location === "indoor" || t.location === "underground" || t.layer?.startsWith("-")) return true;
  if (t.tunnel !== undefined && t.tunnel !== "no") return true;
  if (t.landuse === "military" || t.military !== undefined) return true;
  return false;
}

type Hazard = {kind: "line"; pts: Point[]} | {kind: "area"; pts: Point[]};

function hazardOf(e: OsmElement): Hazard | null {
  const t = e.tags ?? {};
  const pts = (e.geometry ?? []).filter((g): g is {lat: number; lon: number} => g !== null).map((g) => ({lat: g.lat, lng: g.lon}));
  if (pts.length < 2) return null;
  if (t.natural === "water" || t.landuse === "military" || t.military !== undefined) return {kind: "area", pts};
  if (t.waterway !== undefined || /^(motorway|motorway_link|trunk|trunk_link)$/.test(t.highway ?? "") || t.railway !== undefined) return {kind: "line", pts};
  return null;
}

const closed = (pts: readonly Point[]) => pts.length >= 4 && pts[0]!.lat === pts.at(-1)!.lat && pts[0]!.lng === pts.at(-1)!.lng;

/** Whether `p` lies inside the polygon (ray casting; fine at this scale). */
export function insidePolygon(p: Point, poly: readonly Point[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!;
    const b = poly[j]!;
    if (a.lat > p.lat !== b.lat > p.lat && p.lng < ((b.lng - a.lng) * (p.lat - a.lat)) / (b.lat - a.lat) + a.lng) inside = !inside;
  }
  return inside;
}

/** Metres from `p` to the segment a-b (flat projection around p; fine within a few km). */
function toSegmentM(p: Point, a: Point, b: Point): number {
  const kx = 111_320 * Math.cos((p.lat * Math.PI) / 180);
  const ky = 110_540;
  const ax = (a.lng - p.lng) * kx;
  const ay = (a.lat - p.lat) * ky;
  const bx = (b.lng - p.lng) * kx;
  const by = (b.lat - p.lat) * ky;
  const dx = bx - ax;
  const dy = by - ay;
  const len = dx * dx + dy * dy;
  const t = len === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len));
  return Math.hypot(ax + t * dx, ay + t * dy);
}

export function toLineM(p: Point, pts: readonly Point[]): number {
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) best = Math.min(best, toSegmentM(p, pts[i - 1]!, pts[i]!));
  return best;
}

function nearHazard(p: Point, hazards: readonly Hazard[]): boolean {
  for (const h of hazards) {
    if (h.kind === "line" && toLineM(p, h.pts) < HAZARD_LINE_M) return true;
    if (h.kind === "area" && (insidePolygon(p, h.pts) || toLineM(p, h.pts) < HAZARD_AREA_M)) return true;
  }
  return false;
}

/** The point a candidate offers: see the file's comment. */
function pointOf(e: OsmElement, kind: Kind): Point | null {
  if (e.type === "node") return e.lat !== undefined && e.lon !== undefined ? {lat: e.lat, lng: e.lon} : null;
  if (e.center !== undefined && e.geometry === undefined) return {lat: e.center.lat, lng: e.center.lon};
  const pts = (e.geometry ?? []).filter((g): g is {lat: number; lon: number} => g !== null).map((g) => ({lat: g.lat, lng: g.lon}));
  if (pts.length === 0) return null;
  if (kind === "playground") {
    // The edge, not the middle of the swings: halfway along the outline's first side.
    const a = pts[0]!;
    const b = pts[1] ?? a;
    return {lat: (a.lat + b.lat) / 2, lng: (a.lng + b.lng) / 2};
  }
  if (!closed(pts)) return pts[Math.floor(pts.length / 2)]!;
  const ring = pts.slice(0, -1);
  const c = {lat: ring.reduce((s, p) => s + p.lat, 0) / ring.length, lng: ring.reduce((s, p) => s + p.lng, 0) / ring.length};
  // A concave outline's average can fall outside it: then a point on the outline instead.
  return insidePolygon(c, pts) ? c : pts[0]!;
}

/** The country Overpass found the area in (ISO 3166-1 alpha-2), if any. */
export function countryIn(elements: readonly OsmElement[]): string | null {
  for (const e of elements) {
    const c = e.tags?.["ISO3166-1"] ?? e.tags?.["ISO3166-1:alpha2"];
    if (e.type === ("area" as OsmElement["type"]) && c !== undefined && /^[A-Z]{2}$/.test(c)) return c;
    if (c !== undefined && /^[A-Z]{2}$/.test(c) && e.tags?.admin_level === "2") return c;
  }
  return null;
}

/** Every safe candidate in the ring around `origin`. Pure: the elements are Overpass's answer. */
export function candidatesIn(elements: readonly OsmElement[], origin: Point, minM: number, maxM: number): Candidate[] {
  const hazards = elements.map(hazardOf).filter((h): h is Hazard => h !== null);
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const e of elements) {
    const t = e.tags ?? {};
    const kind = kindOf(t);
    if (kind === null || unsafeTags(t)) continue;
    const p = pointOf(e, kind);
    if (p === null) continue;
    const d = distanceM(origin, p);
    if (d < minM || d > maxM) continue;
    if (nearHazard(p, hazards)) continue;
    const osm = `${e.type}/${e.id}`;
    if (seen.has(osm)) continue;
    seen.add(osm);
    out.push({lat: p.lat, lng: p.lng, kind, osm});
  }
  return out;
}

export type SpotResult = {ok: true; spot: Candidate; country: string | null} | {ok: false; reason: "none" | "unavailable"};

const cache = new Map<string, {at: number; elements: OsmElement[]}>();
export const clearSpotCache = () => cache.clear();

/** Asks Overpass (or the cache) for the area around `origin`. */
export async function overpassElements(origin: Point, maxM: number, deps: {fetch?: typeof fetch; url?: string; nowMs?: number} = {}): Promise<OsmElement[] | null> {
  const now = deps.nowMs ?? Date.now();
  const cell = cellOf(origin, maxM);
  const hit = cache.get(cell.key);
  if (hit !== undefined && now - hit.at < CACHE_MS) return hit.elements;
  try {
    const site = process.env.NEXT_PUBLIC_SITE_URL?.trim();
    const r = await (deps.fetch ?? fetch)(deps.url ?? overpassUrl(), {
      method: "POST",
      headers: {"content-type": "application/x-www-form-urlencoded", accept: "application/json", "user-agent": `christmas-coin-drops/1.0${site ? ` (${site})` : ""}`},
      body: `data=${encodeURIComponent(buildQuery(cell.center, cell.radiusM))}`,
      signal: AbortSignal.timeout(20_000),
    });
    if (!r.ok) return null;
    const b = (await r.json()) as {elements?: unknown};
    if (!Array.isArray(b.elements)) return null;
    const elements = b.elements as OsmElement[];
    cache.set(cell.key, {at: now, elements});
    if (cache.size > 5_000) cache.clear();
    return elements;
  } catch {
    return null;
  }
}

/** A random safe spot in the ring around `origin`. */
export async function pickSpot(
  origin: Point,
  ring: {minM: number; maxM: number},
  deps: {fetch?: typeof fetch; url?: string; nowMs?: number; random?: () => number} = {},
): Promise<SpotResult> {
  const elements = await overpassElements(origin, ring.maxM, deps);
  if (elements === null) return {ok: false, reason: "unavailable"};
  const list = candidatesIn(elements, origin, ring.minM, ring.maxM);
  if (list.length === 0) return {ok: false, reason: "none"};
  const i = Math.min(list.length - 1, Math.floor((deps.random ?? Math.random)() * list.length));
  return {ok: true, spot: list[i]!, country: countryIn(elements)};
}
