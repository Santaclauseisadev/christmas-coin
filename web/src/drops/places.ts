/**
 * Place search and the country of a pin, for the admin's drop wizard, through OpenStreetMap's
 * Nominatim (free, no key; its usage policy asks for an identifying user agent, at most one request a
 * second and caching, which this does). Only the team's searches and pins are sent, never claimers'
 * data.
 */

const NOMINATIM = "https://nominatim.openstreetmap.org";
const TTL_MS = 24 * 3_600_000;

const cache = new Map<string, {at: number; value: unknown}>();
let last = 0;

function userAgent(): string {
  const site = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  return `christmas-coin-drops/1.0${site ? ` (${site})` : ""}`;
}

async function ask<T>(path: string, nowMs = Date.now()): Promise<T | null> {
  const hit = cache.get(path);
  if (hit !== undefined && nowMs - hit.at < TTL_MS) return hit.value as T;
  // One request a second across this instance.
  const wait = last + 1_000 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  last = Date.now();
  try {
    const r = await fetch(`${NOMINATIM}${path}`, {headers: {"user-agent": userAgent(), accept: "application/json", "accept-language": "en"}, signal: AbortSignal.timeout(8_000)});
    if (!r.ok) return null;
    const value = (await r.json()) as T;
    cache.set(path, {at: nowMs, value});
    if (cache.size > 10_000) cache.clear();
    return value;
  } catch {
    return null;
  }
}

export interface PlaceHit {
  readonly name: string;
  readonly lat: number;
  readonly lng: number;
  readonly country: string | null;
}

export async function searchPlaces(q: string): Promise<PlaceHit[] | null> {
  const rows = await ask<{display_name: string; lat: string; lon: string; address?: {country_code?: string}}[]>(
    `/search?format=jsonv2&addressdetails=1&limit=5&q=${encodeURIComponent(q.slice(0, 120))}`,
  );
  if (rows === null) return null;
  return rows.map((r) => ({name: r.display_name, lat: Number(r.lat), lng: Number(r.lon), country: r.address?.country_code?.toUpperCase() ?? null}));
}

/** The two-letter country at a point, or null at sea or when unknown. */
export async function countryAt(lat: number, lng: number): Promise<{country: string | null; name: string | null} | null> {
  // Rounded to about 1 km: plenty to know the country, and kinder to the cache.
  const r = await ask<{address?: {country_code?: string}; display_name?: string}>(`/reverse?format=jsonv2&zoom=10&lat=${lat.toFixed(2)}&lon=${lng.toFixed(2)}`);
  if (r === null) return null;
  return {country: r.address?.country_code?.toUpperCase() ?? null, name: r.display_name ?? null};
}
