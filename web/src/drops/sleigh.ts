/**
 * Sleigh drops: a holder taps "Find a sleigh drop near me", and the server places a drop for that
 * wallet alone at a safe public spot 200 to 1,000 m away. They have 30 minutes to walk there and
 * claim it. Prizes come from the day's sleigh pot: an ordinary SOL drop (type `sleigh_pot`, tier
 * `sleigh`) the team funds per UTC day, whose `amount_per_claim` is the prize and whose
 * `claim_limit` is the day's budget divided by it. The program pays a wallet once per drop, so one
 * pot per day is one sleigh prize per wallet per day.
 *
 * This file is the pure part: the settings and their defaults, the day of a pot, and the walk
 * checks. `sleigh-flow.ts` does the I/O.
 */
import {distanceM, validLatLng, type Point} from "./geo";
import type {Reading} from "./checks";
import type {TrailPoint} from "./store";

/* --- settings ---------------------------------------------------------------------------------- */

export interface SleighSettings {
  /** The feature switch (also the admin page's pause button). */
  readonly enabled: boolean;
  /** The prize per claim, in lamports (decimal string). Superseded by `prizeUsd` for new pots. */
  readonly prizeLamports: string;
  /** The prize per claim in US dollars ($5 to $20); new pots pay this much SOL at the price when funded. */
  readonly prizeUsd: number;
  readonly minDistanceM: number;
  readonly maxDistanceM: number;
  /** Minutes to walk there and claim. */
  readonly timeLimitMin: number;
  /** The claim circle around the spot. */
  readonly claimRadiusM: number;
  /** Only verified X accounts (30+ days old, 10+ followers) may ask for a sleigh drop. */
  readonly requireX: boolean;
  /** Before claiming, the holder posts on X with $XMAS or the contract address and pastes the link. */
  readonly requireTweet: boolean;
  /** No stretch of the walk may be faster than this. */
  readonly maxSpeedKmh: number;
}

export const DEFAULT_SLEIGH_SETTINGS: SleighSettings = {
  enabled: false,
  prizeLamports: "5000000",
  prizeUsd: 5,
  minDistanceM: 200,
  maxDistanceM: 1_000,
  timeLimitMin: 30,
  claimRadiusM: 40,
  requireX: true,
  requireTweet: true,
  maxSpeedKmh: 15,
};

/** The sleigh prize per claim is held between these, in US dollars. */
export const SLEIGH_MIN_USD = 5;
export const SLEIGH_MAX_USD = 20;

/**
 * The sleigh prize in lamports for `usd` dollars at `solUsd` dollars per SOL; null when that falls
 * outside $5 to $20 (or the price is unusable).
 */
export function sleighPrizeLamports(usd: number, solUsd: number | null): {lamports: bigint; usd: number} | null {
  if (solUsd === null || !Number.isFinite(solUsd) || solUsd <= 0) return null;
  if (!(usd >= SLEIGH_MIN_USD && usd <= SLEIGH_MAX_USD)) return null;
  const lamports = BigInt(Math.ceil((usd / solUsd) * 1e9));
  const worth = (Number(lamports) / 1e9) * solUsd;
  return worth >= SLEIGH_MIN_USD - 0.01 && worth <= SLEIGH_MAX_USD + 0.01 ? {lamports, usd: worth} : null;
}

/** What the program pays at least per SOL claim (0.001 SOL). */
export const MIN_PRIZE_LAMPORTS = 1_000_000n;

/** The stored settings over the defaults; anything malformed falls back to its default. */
export function readSettings(json: string | null): SleighSettings {
  if (json === null) return DEFAULT_SLEIGH_SETTINGS;
  try {
    const v = validateSettings({...DEFAULT_SLEIGH_SETTINGS, ...(JSON.parse(json) as object)});
    return v.ok ? v.value : DEFAULT_SLEIGH_SETTINGS;
  } catch {
    return DEFAULT_SLEIGH_SETTINGS;
  }
}

const intIn = (v: unknown, lo: number, hi: number) => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;

/** Checks the admin page's settings; every problem is listed. */
export function validateSettings(raw: unknown): {ok: true; value: SleighSettings} | {ok: false; errors: string[]} {
  const b = (raw ?? {}) as Record<string, unknown>;
  const errors: string[] = [];
  if (typeof b.enabled !== "boolean") errors.push("Say whether sleigh drops are on.");
  if (typeof b.prizeLamports !== "string" || !/^[1-9]\d{0,15}$/.test(b.prizeLamports) || BigInt(b.prizeLamports) < MIN_PRIZE_LAMPORTS) errors.push("The prize must be at least 0.001 SOL.");
  const usd = b.prizeUsd === undefined ? DEFAULT_SLEIGH_SETTINGS.prizeUsd : b.prizeUsd;
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd < SLEIGH_MIN_USD || usd > SLEIGH_MAX_USD || Math.round(usd * 100) !== usd * 100) errors.push(`The prize must be $${SLEIGH_MIN_USD} to $${SLEIGH_MAX_USD} per claim.`);
  if (!intIn(b.minDistanceM, 50, 5_000)) errors.push("The nearest distance must be 50 m to 5 km.");
  if (!intIn(b.maxDistanceM, 100, 5_000)) errors.push("The farthest distance must be 100 m to 5 km.");
  else if (intIn(b.minDistanceM, 50, 5_000) && (b.maxDistanceM as number) < (b.minDistanceM as number) + 100) errors.push("The farthest distance must be at least 100 m more than the nearest.");
  if (!intIn(b.timeLimitMin, 5, 120)) errors.push("The time limit must be 5 to 120 minutes.");
  if (!intIn(b.claimRadiusM, 15, 200)) errors.push("The claim radius must be 15 to 200 m.");
  if (typeof b.requireX !== "boolean") errors.push("Say whether a verified X account is required.");
  if (b.requireTweet !== undefined && typeof b.requireTweet !== "boolean") errors.push("Say whether a post on X is required.");
  if (!intIn(b.maxSpeedKmh, 5, 30)) errors.push("The walking speed limit must be 5 to 30 km/h.");
  if (errors.length > 0) return {ok: false, errors};
  return {
    ok: true,
    value: {
      enabled: b.enabled as boolean,
      prizeLamports: b.prizeLamports as string,
      prizeUsd: usd as number,
      minDistanceM: b.minDistanceM as number,
      maxDistanceM: b.maxDistanceM as number,
      timeLimitMin: b.timeLimitMin as number,
      claimRadiusM: b.claimRadiusM as number,
      requireX: b.requireX as boolean,
      requireTweet: b.requireTweet === undefined ? DEFAULT_SLEIGH_SETTINGS.requireTweet : (b.requireTweet as boolean),
      maxSpeedKmh: b.maxSpeedKmh as number,
    },
  };
}

/* --- days and pots ------------------------------------------------------------------------------ */

export const DAY_SECS = 86_400;
/** No new sleigh drops this close to a pot's end, so every walk can be claimed and paid in time. */
export const SPAWN_STOP_BEFORE_END_SECS = 45 * 60;
/** Spawns per wallet (and per X account) per pot: a few tries for a spot that suits. */
export const MAX_SPAWNS_PER_DAY = 3;

/** "2026-12-20" for a unix time (UTC). */
export const utcDay = (secs: number): string => new Date(secs * 1000).toISOString().slice(0, 10);

/** The unix time of 00:00 UTC on "YYYY-MM-DD"; null if not a real date. */
export function dayStart(day: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const t = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(t) || utcDay(t / 1000) !== day) return null;
  return t / 1000;
}

export const potTitle = (day: string) => `Sleigh pot ${day}`;

/** Claims a day's budget buys at this prize (rounded down); 0 if it buys none. */
export function potClaimLimit(budgetLamports: bigint, prizeLamports: bigint): number {
  if (prizeLamports <= 0n) return 0;
  const n = budgetLamports / prizeLamports;
  return n > 100_000n ? 100_000 : Number(n);
}

/* --- the walk ----------------------------------------------------------------------------------- */

export const MIN_TRAIL_READINGS = 4;
/** The trail's first reading must be this close to where the person asked (rounded to ~100 m). */
export const TRAIL_START_M = 250;
/** Readings closer together than this count as one (the page sends one every 20-30 s). */
export const TRAIL_MIN_GAP_MS = 10_000;
/** No stretch of the trip (including before the first and after the last reading) may go unseen this long. */
export const TRAIL_MAX_GAP_MS = 10 * 60_000;
/** A reading's accuracy counts for at most this much when judging a stretch's speed. */
const ACCURACY_ALLOWANCE_M = 30;
/** The origin is stored rounded to about 100 m: this much is forgiven in the overall time check. */
const ORIGIN_ROUNDING_M = 80;

export const WALK_TOO_FAST = "Sleigh drops are for walking: claims from a car or bike aren't accepted.";
export const WALK_UNSEEN = "We couldn't follow your walk to this sleigh drop. Keep this page open all the way there, then try again.";

export type WalkVerdict = {ok: true} | {ok: false; reason: string; message: string; tooFast: boolean};

/** The time-ordered readings with near-duplicates (closer than `TRAIL_MIN_GAP_MS`) dropped. */
export function spacedTrail(trail: readonly TrailPoint[]): TrailPoint[] {
  const out: TrailPoint[] = [];
  for (const p of [...trail].sort((a, b) => a.at - b.at)) {
    if (out.length === 0 || p.at - out.at(-1)!.at >= TRAIL_MIN_GAP_MS) out.push(p);
  }
  return out;
}

/** Km/h between two readings, less what their accuracy allows. */
export function stretchKmh(a: TrailPoint, b: TrailPoint): number {
  const secs = (b.at - a.at) / 1000;
  const moved = Math.max(0, distanceM(a, b) - Math.min(a.accuracy, ACCURACY_ALLOWANCE_M) - Math.min(b.accuracy, ACCURACY_ALLOWANCE_M));
  if (moved === 0) return 0;
  return secs <= 0 ? Infinity : (moved / secs) * 3.6;
}

/**
 * Whether a walk to a sleigh drop is believable:
 *   - its first reading is near where the person asked;
 *   - at least MIN_TRAIL_READINGS readings, with no unseen stretch longer than TRAIL_MAX_GAP_MS
 *     from the spawn to the claim;
 *   - no stretch (the claim's readings included) faster than the speed limit;
 *   - the whole trip took at least the straight-line distance at the speed limit.
 * `arrival` is the claim's own readings at the spot.
 */
export function checkWalk(args: {
  origin: Point;
  spot: Point;
  startedAtMs: number;
  trail: readonly TrailPoint[];
  arrival: readonly Reading[];
  maxSpeedKmh: number;
}): WalkVerdict {
  const unseen = (reason: string): WalkVerdict => ({ok: false, reason, message: WALK_UNSEEN, tooFast: false});
  const fast = (reason: string): WalkVerdict => ({ok: false, reason, message: WALK_TOO_FAST, tooFast: true});
  const trail = spacedTrail(args.trail.filter((p) => p.at >= args.startedAtMs - 60_000));
  const arrival = [...args.arrival].sort((a, b) => a.at - b.at);
  if (trail.length < MIN_TRAIL_READINGS) return unseen(`only ${trail.length} trail readings`);
  const first = trail[0]!;
  const fromOrigin = distanceM(args.origin, first);
  if (fromOrigin > TRAIL_START_M + Math.min(first.accuracy, 100)) return unseen(`trail starts ${Math.round(fromOrigin)} m from the origin`);
  const end = arrival.at(-1)?.at ?? trail.at(-1)!.at;
  const stops = [args.startedAtMs, ...trail.map((p) => p.at), end];
  for (let i = 1; i < stops.length; i++) {
    if (stops[i]! - stops[i - 1]! > TRAIL_MAX_GAP_MS) return unseen(`unseen for ${Math.round((stops[i]! - stops[i - 1]!) / 60_000)} min`);
  }
  const path = [...trail, ...arrival.filter((r) => r.at > trail.at(-1)!.at).map((r) => ({at: r.at, lat: r.lat, lng: r.lng, accuracy: r.accuracy}))];
  for (let i = 1; i < path.length; i++) {
    const kmh = stretchKmh(path[i - 1]!, path[i]!);
    if (kmh > args.maxSpeedKmh) return fast(`stretch at ${Number.isFinite(kmh) ? Math.round(kmh) : "∞"} km/h`);
  }
  const straight = Math.max(0, distanceM(args.origin, args.spot) - ORIGIN_ROUNDING_M);
  const minSecs = straight / (args.maxSpeedKmh / 3.6);
  const tookSecs = (end - args.startedAtMs) / 1000;
  if (tookSecs < minSecs) return fast(`${Math.round(straight)} m in ${Math.round(tookSecs)} s`);
  return {ok: true};
}

/* --- readings ----------------------------------------------------------------------------------- */

/** One reading from the page (spawn or track); null when malformed. */
export function parseOneReading(raw: unknown): Reading | null {
  const r = raw as Record<string, unknown> | null;
  if (r === null || typeof r !== "object" || !validLatLng(r.lat, r.lng)) return null;
  if (typeof r.accuracy !== "number" || !Number.isFinite(r.accuracy) || r.accuracy <= 0 || typeof r.at !== "number" || !Number.isFinite(r.at)) return null;
  return {lat: r.lat as number, lng: r.lng as number, accuracy: r.accuracy, at: r.at};
}

/** A reading used to place or follow a sleigh drop must be this precise and this fresh. */
export const SPAWN_MAX_ACCURACY_M = 100;
export const READING_MAX_AGE_MS = 60_000;
export const READING_SKEW_MS = 30_000;

export function readingProblem(r: Reading, nowMs: number): string | null {
  if (nowMs - r.at > READING_MAX_AGE_MS || r.at > nowMs + READING_SKEW_MS) return "Your location reading is out of date. Try again.";
  if (r.accuracy > SPAWN_MAX_ACCURACY_M) return "Your location isn't precise enough. Turn on precise location, step outside and try again.";
  return null;
}

/** A coordinate rounded to about 100 m (as stored for the origin and shown on the team's map). */
export const round100 = (v: number) => Math.round(v * 1_000) / 1_000;
