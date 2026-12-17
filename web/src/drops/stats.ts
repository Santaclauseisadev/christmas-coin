/**
 * The public live board on the home page: live drops grouped by town or city, the latest paid
 * claims, and everything paid so far. Only public facts are shown: drop places are public already,
 * wallets are cut to their first and last characters, and sleigh drops (which sit near the person
 * who asked for one) never show a place at all.
 *
 * Town names come from OpenStreetMap's Nominatim, looked up once per ~10 km map cell (a drop's
 * public pin, never anyone's own position) and cached in `place_cells`. Lookups are few and slow on
 * purpose (Nominatim asks for at most one a second), so a new city may read as its country for a
 * minute or two.
 */
import {isSleighPot, type CellName, type DropRow, type DropsStore} from "./store";
import {isNftDrop} from "./mint";
import {onePerPlace} from "./view";

const NOMINATIM = "https://nominatim.openstreetmap.org/reverse";
const USER_AGENT = "ChristmasCoin-drops/1.0 (+https://christmas-coin.vercel.app)";
/** New Nominatim lookups one request may make (each waits ~1.1 s after the previous one). */
const LOOKUPS_PER_CALL = 3;
const RECENT = 20;

export interface CityStat {
  readonly key: string;
  readonly name: string;
  readonly country: string | null;
  readonly lat: number;
  readonly lng: number;
  readonly liveDrops: number;
  readonly claimsLeft: number;
}

export interface RecentClaim {
  readonly id: string;
  readonly at: number;
  readonly wallet: string;
  readonly place: string;
  readonly sleigh: boolean;
  readonly dropTitle: string | null;
  readonly mint: string;
  readonly amount: string;
  readonly nft: boolean;
  readonly sig: string | null;
}

export interface LiveStats {
  readonly at: number;
  readonly cities: readonly CityStat[];
  readonly recent: readonly RecentClaim[];
  readonly totals: {
    readonly liveDrops: number;
    readonly cities: number;
    readonly claims: number;
    readonly claimers: number;
    readonly prizes: readonly {mint: string; nft: boolean; claims: number; amount: string}[];
  };
}

export const cellOf = (p: {lat: number; lng: number}): string => `${p.lat.toFixed(1)},${p.lng.toFixed(1)}`;

export const shortWallet = (w: string): string => (w.length <= 10 ? w : `${w.slice(0, 4)}…${w.slice(-4)}`);

/** An ISO country code as an English name ("GB" → "United Kingdom"); the code itself if unknown. */
export function countryName(code: string | null | undefined): string | null {
  if (!code) return null;
  try {
    return new Intl.DisplayNames(["en"], {type: "region"}).of(code.toUpperCase()) ?? code;
  } catch {
    return code;
  }
}

export type Lookup = (lat: number, lng: number) => Promise<CellName | null>;

/** Nominatim's town or city for a point (city level), or null when the lookup fails. */
export const nominatimLookup: Lookup = async (lat, lng) => {
  const url = `${NOMINATIM}?format=jsonv2&zoom=10&accept-language=en&lat=${lat.toFixed(3)}&lon=${lng.toFixed(3)}`;
  const r = await fetch(url, {headers: {"user-agent": USER_AGENT}, signal: AbortSignal.timeout(4_000)}).catch(() => null);
  if (r === null || !r.ok) return null;
  const b = (await r.json().catch(() => null)) as {address?: Record<string, string>} | null;
  const a = b?.address ?? {};
  const city = a.city ?? a.town ?? a.village ?? a.municipality ?? a.county ?? a.state ?? null;
  return {city, country: a.country_code ? a.country_code.toUpperCase() : null};
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Names for the given cells: cached ones, plus up to `LOOKUPS_PER_CALL` new lookups. */
async function names(store: DropsStore, points: readonly {lat: number; lng: number}[], lookup: Lookup | null, now: number): Promise<Map<string, CellName>> {
  const out = new Map<string, CellName>();
  const missing: {cell: string; lat: number; lng: number}[] = [];
  for (const p of points) {
    const cell = cellOf(p);
    if (out.has(cell) || missing.some((m) => m.cell === cell)) continue;
    const got = await store.getCell(cell);
    if (got === undefined) missing.push({cell, ...p});
    else out.set(cell, got);
  }
  if (lookup === null) return out;
  for (const [i, m] of missing.slice(0, lookup === nominatimLookup ? LOOKUPS_PER_CALL : missing.length).entries()) {
    if (i > 0 && lookup === nominatimLookup) await sleep(1_100);
    const name = await lookup(m.lat, m.lng);
    if (name === null) continue;
    await store.setCell(m.cell, name, now);
    out.set(m.cell, name);
  }
  return out;
}

function placeName(d: Pick<DropRow, "lat" | "lng" | "country">, named: Map<string, CellName>): {name: string; country: string | null} {
  const n = named.get(cellOf(d));
  const country = n?.country ?? (d.country || null);
  return {name: n?.city ?? countryName(country) ?? "Somewhere festive", country: countryName(country)};
}

export async function liveStats(store: DropsStore, now: number, lookup: Lookup | null = nominatimLookup): Promise<LiveStats> {
  const [live, recent, totals] = await Promise.all([store.liveDrops(now), store.recentPaid(RECENT), store.paidTotals()]);
  const places = onePerPlace(live);
  const left = new Map<string, number>();
  await Promise.all(
    live.map(async (d) => {
      const used = await store.liveClaimCount(d.id);
      const k = `${d.groupId}:${d.place}`;
      left.set(k, (left.get(k) ?? 0) + Math.max(0, d.claimLimit - used));
    }),
  );
  const shown = recent.filter((r) => !isSleighPot(r.drop));
  const named = await names(store, [...places, ...shown.map((r) => r.drop)], lookup, now);

  const byCity = new Map<string, {name: string; country: string | null; lat: number; lng: number; n: number; left: number}>();
  for (const d of places) {
    const {name, country} = placeName(d, named);
    const key = `${name}|${country ?? ""}`;
    const e = byCity.get(key) ?? {name, country, lat: 0, lng: 0, n: 0, left: 0};
    e.lat += d.lat;
    e.lng += d.lng;
    e.n++;
    e.left += left.get(`${d.groupId}:${d.place}`) ?? 0;
    byCity.set(key, e);
  }
  const cities = [...byCity.entries()]
    .map(([key, e]): CityStat => ({key, name: e.name, country: e.country, lat: e.lat / e.n, lng: e.lng / e.n, liveDrops: e.n, claimsLeft: e.left}))
    .sort((a, b) => b.liveDrops - a.liveDrops || b.claimsLeft - a.claimsLeft || a.name.localeCompare(b.name));

  return {
    at: now,
    cities,
    recent: recent.map(({claim, drop}): RecentClaim => {
      const sleigh = isSleighPot(drop);
      return {
        id: claim.id,
        at: claim.updatedAt,
        wallet: shortWallet(claim.wallet),
        place: sleigh ? "a sleigh drop" : placeName(drop, named).name,
        sleigh,
        dropTitle: sleigh ? null : drop.title,
        mint: drop.mint,
        amount: drop.amountPerClaim,
        nft: isNftDrop(drop.tokenProgram),
        sig: claim.paidSig,
      };
    }),
    totals: {
      liveDrops: places.length,
      cities: cities.length,
      claims: totals.claims,
      claimers: totals.claimers,
      prizes: totals.prizes.map((p) => ({mint: p.mint, nft: isNftDrop(p.tokenProgram), claims: p.claims, amount: p.amount})).sort((a, b) => b.claims - a.claims),
    },
  };
}
