/**
 * The claim checks as pure functions: no I/O, the clock passed in. The claim pipeline (`claim.ts`)
 * gathers the facts and runs these in order.
 *
 *    0  the drop is open           1  the code            2  wallet ownership
 *    3  one claim per wallet       4  wallet age          5  per-person limits
 *    6  no VPN, proxy, Tor         7  network location    8  GPS inside the radius
 *    9  GPS looks real            10  impossible travel  11  rate limits
 *
 * (12, the payout review, runs in the payout worker.) Each failure carries a plain message for the
 * claimer and an internal reason for the log. Checks 6, 7, 9 and 10 are risk signals: the claimer
 * only ever sees GENERIC, so the message does not teach a cheater which signal tripped.
 */
import type {ClaimRow, DropRow} from "./store";
import {centroid, distanceM, validLatLng, type Point} from "./geo";
import {MAX_IP_DISTANCE_M, type IpFacts} from "./network";

export const GENERIC = "This claim couldn't be verified here.";

export interface Fail {
  readonly ok: false;
  /** The check number (0 for the drop's own state). */
  readonly check: number;
  /** Internal, for the attempt log. Never shown for checks 6, 7, 9, 10. */
  readonly reason: string;
  readonly message: string;
  readonly status: number;
  /** Counts toward the lockout. A "wait" (a service down) does not. */
  readonly counts: boolean;
  readonly wait?: true;
}
export type Pass = {readonly ok: true};
export type Check = Pass | Fail;

export const PASS: Pass = {ok: true};

export function fail(check: number, reason: string, message: string, status = 403, counts = true): Fail {
  return {ok: false, check, reason, message: [6, 7, 9, 10].includes(check) ? GENERIC : message, status, counts};
}

export function waitFail(reason: string): Fail {
  return {ok: false, check: 0, reason: `wait:${reason}`, message: "We couldn't finish the checks just now. Nothing was used up; try again in a minute.", status: 503, counts: false, wait: true};
}

/* --- Drop state ------------------------------------------------------------------------------- */

/** No new claims this close to a drop's end: the payout worker pays within a few minutes. */
export const CLAIMS_CLOSE_BEFORE_END_SECS = 5 * 60;

export function checkDropOpen(drop: DropRow, liveClaims: number, nowSecs: number): Check {
  if (drop.status === "paused") return fail(0, "drop paused", "This drop is paused for now.", 409, false);
  if (drop.status !== "active") return fail(0, `drop ${drop.status}`, "This drop isn't open.", 409, false);
  if (nowSecs < drop.opensAt) return fail(0, "not open yet", "This drop hasn't opened yet.", 409, false);
  if (nowSecs >= drop.expiresAt) return fail(0, "expired", "This drop has ended.", 410, false);
  // The program refuses payouts after expiry, so the last few minutes take no new claims rather
  // than approve ones that can't be paid.
  if (nowSecs >= drop.expiresAt - CLAIMS_CLOSE_BEFORE_END_SECS) return fail(0, "closing", "This drop has stopped taking claims; it ends in a few minutes.", 410, false);
  if (liveClaims >= drop.claimLimit) return fail(0, "full", "Every claim in this drop has been taken.", 410, false);
  return PASS;
}

/* --- 4: wallet age ----------------------------------------------------------------------------- */

export const WALLET_MIN_AGE_SECS = 30 * 60;

/** Age from the wallet's first Solana transaction or its first sign-in here, whichever is earlier. */
export function checkWalletAge(firstSeenAt: number, firstTxAt: number | null, nowSecs: number): Check {
  const since = firstTxAt === null ? firstSeenAt : Math.min(firstSeenAt, firstTxAt);
  const left = since + WALLET_MIN_AGE_SECS - nowSecs;
  if (left <= 0) return PASS;
  const mins = Math.ceil(left / 60);
  return fail(4, `wallet age ${Math.floor((nowSecs - since) / 60)} min`, `This wallet is new here. Wallets can claim 30 minutes after their first use; try again in ${mins} minute${mins === 1 ? "" : "s"}.`, 403, false);
}

/* --- 5: claim limits per person ------------------------------------------------------------------ */

export const DAILY_CAP = 3;
export const DAILY_CAP_X = 10;
const DAY = 86_400;

export interface Claimer {
  readonly wallet: string;
  /** The passkey's credential id, or `wallet:<address>` when the phone brought none. */
  readonly device: string;
  /** A verified X account id, or null (no X, or X not verified). */
  readonly x?: string | null;
}

/**
 * The per-person rules:
 *   - always one claim per place, per wallet, phone and X account;
 *   - an X account is tied to one wallet per drop;
 *   - without verified X (or when the drop doesn't allow it): one place per drop, counted per
 *     wallet and phone (and X account);
 *   - per day across every drop: DAILY_CAP without X (per phone and per wallet), DAILY_CAP_X with
 *     a verified X account (per X account and per phone).
 * `claims` are this person's live claims (any wallet, phone or X match), newest first. `placeIds`:
 * every row of the place (one per prize); a claim on any of them is a claim at this place.
 */
export function checkPersonLimits(drop: DropRow, who: Claimer, claims: readonly ClaimRow[], nowSecs: number, placeIds: ReadonlySet<string> = new Set([drop.id])): Check {
  const x = who.x ?? null;
  const mine = (c: ClaimRow) => c.wallet === who.wallet || c.device === who.device || (x !== null && c.xAccount === x);
  if (claims.some((c) => (c.dropId === drop.id || placeIds.has(c.dropId)) && mine(c))) return fail(5, "already claimed this place", "You've already claimed this drop.", 409);
  if (x !== null && claims.some((c) => c.groupId === drop.groupId && c.xAccount === x && c.wallet !== who.wallet)) {
    return fail(5, "X account used with another wallet in this drop", "This X account has already claimed this drop with another wallet.", 409);
  }
  const multi = x !== null && drop.allowXMulti === true;
  if (!multi && claims.some((c) => c.groupId === drop.groupId && mine(c))) {
    const hint = drop.allowXMulti === true && x === null ? " With a verified X account you can collect every location." : "";
    return fail(5, "already claimed a place of this drop", `You've already claimed this drop.${hint}`, 409);
  }
  const today = claims.filter((c) => c.createdAt > nowSecs - DAY);
  if (x === null) {
    const byDevice = today.filter((c) => c.device === who.device).length;
    const byWallet = today.filter((c) => c.wallet === who.wallet).length;
    if (byDevice >= DAILY_CAP || byWallet >= DAILY_CAP) {
      return fail(5, `daily cap (device ${byDevice}, wallet ${byWallet})`, `You've reached today's limit of ${DAILY_CAP} claims. Try again tomorrow, or verify an X account for up to ${DAILY_CAP_X} a day.`, 429);
    }
  } else {
    const byX = today.filter((c) => c.xAccount === x).length;
    const byDevice = today.filter((c) => c.device === who.device).length;
    if (byX >= DAILY_CAP_X || byDevice >= DAILY_CAP_X) {
      return fail(5, `daily cap with X (x ${byX}, device ${byDevice})`, `You've reached today's limit of ${DAILY_CAP_X} claims. Try again tomorrow.`, 429);
    }
  }
  return PASS;
}

/* --- 8 and 9: GPS ------------------------------------------------------------------------------- */

export interface Reading {
  readonly lat: number;
  readonly lng: number;
  /** Metres, as the browser reports `coords.accuracy`. */
  readonly accuracy: number;
  /** Milliseconds since the epoch, the reading's own timestamp. */
  readonly at: number;
}

export const READINGS = 3;
export const MAX_ACCURACY_M = 50;
export const MAX_READING_AGE_MS = 60_000;
/** Phone GPS drifts: a reading this far beyond the drop's edge still counts as inside. */
export const GPS_GRACE_M = 20;
/** A phone's clock may run this far ahead of the server's. */
export const CLOCK_SKEW_MS = 30_000;
/** Between two readings a phone cannot plausibly move faster than this, beyond their accuracy. */
const MAX_WALK_MPS = 50;

/** Parses the phone's readings; null when they are not three-or-more well-formed readings. */
export function parseReadings(raw: unknown): Reading[] | null {
  if (!Array.isArray(raw) || raw.length < READINGS || raw.length > 10) return null;
  const out: Reading[] = [];
  for (const r of raw as Record<string, unknown>[]) {
    if (r === null || typeof r !== "object" || !validLatLng(r.lat, r.lng)) return null;
    if (typeof r.accuracy !== "number" || !Number.isFinite(r.accuracy) || typeof r.at !== "number" || !Number.isFinite(r.at)) return null;
    out.push({lat: r.lat as number, lng: r.lng as number, accuracy: r.accuracy, at: r.at});
  }
  return out;
}

/** Check 8: every reading inside the radius (with `GPS_GRACE_M` to spare), precise enough, and fresh. */
export function checkGpsInside(drop: Point & {radiusM: number}, readings: readonly Reading[], nowMs: number): Check {
  const maxAcc = Math.min(MAX_ACCURACY_M, drop.radiusM);
  for (const r of readings) {
    if (nowMs - r.at > MAX_READING_AGE_MS || r.at > nowMs + CLOCK_SKEW_MS) {
      return fail(8, `stale reading (${Math.round((nowMs - r.at) / 1000)} s)`, "Your location readings are out of date. Try again.", 403, false);
    }
  }
  for (const r of readings) {
    if (r.accuracy > maxAcc) return fail(8, `accuracy ${Math.round(r.accuracy)} m > ${maxAcc} m`, "Your location isn't precise enough. Turn on precise location, step into the open and try again.", 403, false);
  }
  for (const r of readings) {
    const d = distanceM(drop, r);
    if (d > drop.radiusM + GPS_GRACE_M) return fail(8, `reading ${Math.round(d)} m from the drop (radius ${drop.radiusM} m + ${GPS_GRACE_M} m grace)`, "You're not inside the drop area yet. Move closer and try again.");
  }
  return PASS;
}

/** Check 9: the readings look like a real GPS, and agree with where the network puts the phone. */
export function checkGpsReal(readings: readonly Reading[], ipFacts: readonly IpFacts[]): Check {
  if (readings.some((r) => r.accuracy <= 0)) return fail(9, "accuracy 0", "");
  const first = readings[0]!;
  if (readings.every((r) => Math.abs(r.lat - first.lat) < 1e-9 && Math.abs(r.lng - first.lng) < 1e-9)) return fail(9, "identical readings", "");
  if (new Set(readings.map((r) => r.at)).size !== readings.length) return fail(9, "duplicate timestamps", "");
  const byTime = [...readings].sort((a, b) => a.at - b.at);
  for (let i = 1; i < byTime.length; i++) {
    const a = byTime[i - 1]!;
    const b = byTime[i]!;
    const moved = distanceM(a, b) - a.accuracy - b.accuracy;
    if (moved > MAX_WALK_MPS * ((b.at - a.at) / 1000)) return fail(9, `readings jump ${Math.round(moved)} m in ${b.at - a.at} ms`, "");
  }
  const here = centroid(readings);
  for (const f of ipFacts) {
    if (f.lat === null || f.lng === null) return fail(9, `${f.source}: no IP location to compare`, "");
    const d = distanceM(here, {lat: f.lat, lng: f.lng});
    if (d > MAX_IP_DISTANCE_M) return fail(9, `GPS ${Math.round(d / 1000)} km from ${f.source}'s IP location`, "");
  }
  return PASS;
}

/* --- 10: impossible travel ----------------------------------------------------------------------- */

export const MAX_SPEED_KMH = 900;

export interface PastClaim {
  readonly lat: number;
  readonly lng: number;
  readonly radiusM: number;
  readonly at: number;
}

/**
 * Compared with the wallet's and the phone's last claim anywhere: the implied speed between the two
 * places (less both radii, since a claim can be anywhere inside its place) must be at most 900 km/h.
 */
export function checkTravel(here: Point & {radiusM: number}, last: readonly PastClaim[], nowSecs: number): Check {
  for (const p of last) {
    const gap = distanceM(here, p) - here.radiusM - p.radiusM;
    if (gap <= 0) continue;
    const hours = Math.max(nowSecs - p.at, 0) / 3_600;
    const kmh = hours === 0 ? Infinity : gap / 1000 / hours;
    if (kmh > MAX_SPEED_KMH) return fail(10, `implied ${Number.isFinite(kmh) ? Math.round(kmh) : "∞"} km/h since the last claim`, "");
  }
  return PASS;
}

/* --- 11: rate limits ----------------------------------------------------------------------------- */

export const MAX_ATTEMPTS_PER_HOUR = 10;
export const LOCKOUT_FAILURES = 5;
/**
 * A crowd at an event often shares one venue Wi-Fi or mobile address, so a drop marked as a crowd
 * event ("event" tier) gets generous per-IP limits. Other drops, phones and wallets keep the strict
 * limits above.
 */
export const EVENT_IP_ATTEMPTS_PER_HOUR = 200;
export const EVENT_IP_LOCKOUT_FAILURES = 100;

/** The per-IP limits for a drop's tier. */
export function ipLimitsFor(tier: string): {attempts: number; lockout: number} {
  return tier === "event" ? {attempts: EVENT_IP_ATTEMPTS_PER_HOUR, lockout: EVENT_IP_LOCKOUT_FAILURES} : {attempts: MAX_ATTEMPTS_PER_HOUR, lockout: LOCKOUT_FAILURES};
}

/** Counts are the last hour's attempts for one key (IP, phone or wallet), before this one. */
export function checkRate(
  what: "ip" | "device" | "wallet",
  counts: {total: number; failed: number},
  limits: {attempts: number; lockout: number} = {attempts: MAX_ATTEMPTS_PER_HOUR, lockout: LOCKOUT_FAILURES},
): Check {
  if (counts.failed >= limits.lockout) return fail(11, `${what} locked out (${counts.failed} failures in an hour)`, "Too many failed tries. Please wait an hour and try again.", 429, false);
  if (counts.total >= limits.attempts) return fail(11, `${what} over ${limits.attempts} attempts an hour`, "Too many tries. Please wait an hour and try again.", 429, false);
  return PASS;
}
