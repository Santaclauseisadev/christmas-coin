/**
 * Sleigh drops on the server: the day's pot, asking for a sleigh drop (spawn), following the walk
 * (track), and claiming it. The rules themselves are in `sleigh.ts`; the spot comes from
 * `overpass.ts`; the claim reuses the drop claim checks (`checks.ts`, `network.ts`, `auth.ts`,
 * `passkeys.ts`, `conditions.ts`) against the spawn's point and radius, and queues an ordinary
 * claim on the pot for the payout worker.
 *
 * Reservations: an active, unexpired spawn holds one claim of its pot, so the pot never promises
 * more than it holds: live claims + active spawns <= the pot's claim limit, checked under a lock.
 * Spawns past their time are marked expired whenever spawns are read, which frees their claim.
 */
import {NO_PRICE, withHoldFloor, type HoldFloor} from "./price";
import {randomUUID} from "node:crypto";
import {sleighClaimStatement, verifySignIn} from "./auth";
import {
  checkDropOpen,
  checkGpsInside,
  checkGpsReal,
  checkPersonLimits,
  checkRate,
  checkTravel,
  checkWalletAge,
  fail,
  GENERIC,
  GPS_GRACE_M,
  parseReadings,
  waitFail,
  type Fail,
  type PastClaim,
  type Reading,
} from "./checks";
import {checkConditions, type PublicConditions} from "./conditions";
import {ipHash, seal, unseal} from "./crypto";
import {centroid, coarse, distanceM, type Point} from "./geo";
import {judgeNetwork, MAX_IP_DISTANCE_M, type IpFacts, type NetworkFacts} from "./network";
import type {SpotResult} from "./overpass";
import {verifyDevice, type RelyingParty} from "./passkeys";
import {
  checkWalk,
  DAY_SECS,
  MAX_SPAWNS_PER_DAY,
  parseOneReading,
  readingProblem,
  readSettings,
  round100,
  SPAWN_STOP_BEFORE_END_SECS,
  stretchKmh,
  WALK_TOO_FAST,
  type SleighSettings,
} from "./sleigh";
import type {ClaimRow, DropRow, DropsStore, SpawnRow, TrailPoint} from "./store";
import {judgeX, type XFacts} from "./x";

/* --- the sleigh session ------------------------------------------------------------------------ */

export const SLEIGH_COOKIE = "xmas_sleigh";
export const SLEIGH_SESSION_SECS = 12 * 3_600;

export function sealSleighSession(root: Buffer, wallet: string, exp: number): string {
  return seal(root, "xmas-sleigh-session", Buffer.from(JSON.stringify({wallet, exp}), "utf8"));
}

/** The wallet of a live sleigh session cookie, or null. */
export function openSleighSession(root: Buffer, value: string | undefined, now: number): string | null {
  if (!value) return null;
  const raw = unseal(root, "xmas-sleigh-session", value);
  if (raw === null) return null;
  try {
    const s = JSON.parse(raw.toString("utf8")) as {wallet?: unknown; exp?: unknown};
    return typeof s.wallet === "string" && typeof s.exp === "number" && s.exp > now ? s.wallet : null;
  } catch {
    return null;
  }
}

/* --- settings and the pot ---------------------------------------------------------------------- */

export async function loadSettings(store: DropsStore): Promise<SleighSettings> {
  return readSettings(await store.getSleighSettings().catch(() => null));
}

export interface PotState {
  readonly pot: DropRow;
  readonly claimed: number;
  readonly reserved: number;
  readonly left: number;
  /** New sleigh drops stop at this time (45 minutes before the pot ends). */
  readonly spawnUntil: number;
}

/** The pot paying sleigh drops right now (active, open, not ended), with its numbers; else null. */
export async function todaysPot(store: DropsStore, now: number): Promise<PotState | null> {
  const pots = (await store.sleighPots(now)).filter((p) => p.status === "active" && p.opensAt <= now && now < p.expiresAt);
  let best: PotState | null = null;
  for (const pot of pots) {
    const s = await potState(store, pot, now);
    if (best === null || s.left > best.left) best = s;
  }
  return best;
}

export async function potState(store: DropsStore, pot: DropRow, now: number): Promise<PotState> {
  const claimed = await store.liveClaimCount(pot.id);
  const reserved = await store.activeSpawnCount(pot.id, now);
  return {pot, claimed, reserved, left: Math.max(0, pot.claimLimit - claimed - reserved), spawnUntil: pot.expiresAt - SPAWN_STOP_BEFORE_END_SECS};
}

/* --- shared deps -------------------------------------------------------------------------------- */

export interface SleighDeps {
  readonly store: DropsStore;
  readonly nowMs: number;
  readonly root: Buffer;
  readonly ip: string | null;
  readonly xSession: {readonly id: string; readonly token: string} | null;
  readonly network: (ip: string) => Promise<NetworkFacts>;
  readonly xFacts: (token: string, id: string) => Promise<XFacts | {error: string}>;
  readonly walletFirstTx: (wallet: string, cutoff: number) => Promise<number | null | "error">;
  /** A wallet's raw balance of a token now; null when unknown. */
  readonly holding: (wallet: string, mint: string) => Promise<bigint | null>;
  /** The $20 holding floor (`price.ts`); absent: the pot's stored minimum alone. */
  readonly holdFloor?: HoldFloor;
  readonly holdLabel?: (mint: string, minimum: string) => Promise<string>;
  readonly log?: (line: string) => void;
  readonly newId?: () => string;
}

export type SleighOutcome<T> = {ok: true; value: T} | {ok: false; status: number; message: string; retry: boolean};
const no = (status: number, message: string, retry = false) => ({ok: false, status, message, retry}) as const;
const fromFail = (f: Fail) => no(f.status, f.message, f.wait === true);

/** The X account to use: verified (or null), and the refusal when X is required and missing. */
async function xIdentity(deps: SleighDeps, settings: SleighSettings, now: number): Promise<{x: string | null} | {refuse: SleighOutcome<never>}> {
  let x: string | null = null;
  if (deps.xSession !== null) {
    const facts = await deps.xFacts(deps.xSession.token, deps.xSession.id);
    if ("error" in facts) {
      if (settings.requireX) return {refuse: no(503, "X couldn't confirm your account just now. Try again in a minute.", true)};
    } else {
      const v = judgeX(facts, now);
      if (v.kind === "verified") x = v.id;
    }
  }
  if (settings.requireTweet && deps.xSession === null) return {refuse: no(403, "Sign in with X first: you'll post about the coin on X to claim a sleigh drop.")};
  if (settings.requireX && x === null) {
    return {refuse: no(403, deps.xSession === null ? "Sleigh drops are for verified X accounts. Verify with X first." : "Sleigh drops need a verified X account (30+ days old, 10+ followers), and this one isn't yet.")};
  }
  return {x};
}

/** The pot's hold condition, decided now for this wallet. */
async function holdCheck(deps: SleighDeps, pot: DropRow, wallet: string, xVerified: boolean): Promise<SleighOutcome<string>> {
  const stored = (await deps.store.getConditions(pot.groupId))?.conditions ?? null;
  if (stored === null || stored.hold === null) return no(503, "Today's sleigh pot isn't set up for holders. Ask the team.");
  const floored = await withHoldFloor(stored, deps.holdFloor);
  if (!floored.ok || floored.conditions.hold === null) return no(503, NO_PRICE, true);
  const hold = floored.conditions.hold;
  const c: PublicConditions = {...floored.conditions, hold: {...hold, mode: "claim"}};
  const balance = await deps.holding(wallet, hold.mint).catch(() => null);
  const label = (await deps.holdLabel?.(hold.mint, hold.minimum).catch(() => null)) ?? `at least ${hold.minimum} units of Christmas Coin`;
  const v = checkConditions(c, {inSnapshot: null, balance, xVerified, onAllowlist: true}, label);
  if (!v.ok) return no(v.wait ? 503 : 403, v.reason.replace("This drop is", "Sleigh drops are"), v.wait === true);
  return {ok: true, value: hold.minimum};
}

/** Check 6-7 for a sleigh drop: no VPN or proxy, the IP in the spot's country and within 500 km. */
export function judgeSleighNetwork(ip: string, net: Extract<NetworkFacts, {ok: true}>, spot: Point & {country: string | null}): {ok: true} | {ok: false; reason: string} {
  const country = spot.country ?? net.facts[0]?.country ?? "";
  const v = judgeNetwork(ip, net.facts, {...spot, country}, net.relay ?? null);
  return v.ok ? v : {ok: false, reason: `${v.check}:${v.reason}`};
}

async function logTry(deps: SleighDeps, a: {dropId: string; wallet: string | null; device?: string | null; ok: boolean; reason: string; failed: boolean; facts?: IpFacts | null; readings?: Reading[] | null; claimId?: string | null; distance?: number | null; inside?: boolean | null}) {
  await deps.store
    .logAttempt({
      at: Math.floor(deps.nowMs / 1000),
      dropId: a.dropId,
      ip: deps.ip,
      ipHash: deps.ip === null ? null : ipHash(deps.root, deps.ip),
      device: a.device ?? null,
      wallet: a.wallet,
      ok: a.ok,
      reason: a.reason,
      failed: a.failed,
      gps: a.readings ? JSON.stringify(a.readings) : null,
      ipCountry: a.facts?.country ?? null,
      ipLat: a.facts?.lat ?? null,
      ipLng: a.facts?.lng ?? null,
      ipAsn: a.facts?.asn ?? null,
      inside: a.inside ?? null,
      distanceM: a.distance ?? null,
      claimId: a.claimId ?? null,
    })
    .catch(() => undefined);
}

/* --- eligibility (the button) ------------------------------------------------------------------ */

export interface SleighStatus {
  readonly enabled: boolean;
  readonly settings: Pick<SleighSettings, "prizeLamports" | "minDistanceM" | "maxDistanceM" | "timeLimitMin" | "claimRadiusM" | "requireX" | "maxSpeedKmh">;
  readonly pot: {id: string; endsAt: number; spawnUntil: number; left: number; prizeLamports: string; hold: {mint: string; minimum: string} | null} | null;
  /** Why the button is grey for this wallet, or null when it can be used. */
  readonly blocked: string | null;
  readonly doneToday: boolean;
  readonly active: PublicSpawn | null;
}

export interface PublicSpawn {
  readonly id: string;
  readonly lat: number;
  readonly lng: number;
  readonly radiusM: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly status: SpawnRow["status"];
  readonly claimId: string | null;
  readonly trailCount?: number;
  /** Whether the holder's X post about the coin has passed (`tweet.ts`). */
  readonly tweeted: boolean;
}

export const publicSpawn = (s: SpawnRow, trailCount?: number): PublicSpawn => ({
  id: s.id,
  lat: s.lat,
  lng: s.lng,
  radiusM: s.radiusM,
  createdAt: s.createdAt,
  expiresAt: s.expiresAt,
  status: s.status,
  claimId: s.claimId,
  tweeted: (s.tweetId ?? null) !== null,
  ...(trailCount !== undefined ? {trailCount} : {}),
});

/**
 * What the map's button shows for `wallet` (null: not connected). Cheap reads only, except the
 * holder balance; X is only "signed in or not" here (the spawn asks X itself).
 */
export async function sleighStatus(
  store: DropsStore,
  args: {wallet: string | null; sessionWallet: string | null; xSignedIn: boolean; now: number; holding?: (wallet: string, mint: string) => Promise<bigint | null>; holdFloor?: HoldFloor},
): Promise<SleighStatus> {
  const {now} = args;
  await store.expireSpawns(now).catch(() => 0);
  const settings = await loadSettings(store);
  const pub = {
    prizeLamports: settings.prizeLamports,
    prizeUsd: settings.prizeUsd,
    minDistanceM: settings.minDistanceM,
    maxDistanceM: settings.maxDistanceM,
    timeLimitMin: settings.timeLimitMin,
    claimRadiusM: settings.claimRadiusM,
    requireX: settings.requireX,
    requireTweet: settings.requireTweet,
    maxSpeedKmh: settings.maxSpeedKmh,
  };
  const p = await todaysPot(store, now);
  const storedCond = p === null ? null : ((await store.getConditions(p.pot.groupId))?.conditions ?? null);
  const floored = storedCond === null ? null : await withHoldFloor(storedCond, args.holdFloor);
  const hold = floored?.ok ? floored.conditions.hold : (storedCond?.hold ?? null);
  const potView = p === null ? null : {id: p.pot.id, endsAt: p.pot.expiresAt, spawnUntil: p.spawnUntil, left: p.left, prizeLamports: p.pot.amountPerClaim, hold: hold === null ? null : {mint: hold.mint, minimum: hold.minimum, minUsd: hold.minUsd ?? null}};
  let blocked: string | null = null;
  let doneToday = false;
  let active: PublicSpawn | null = null;
  let elsewhere = false;
  if (args.wallet !== null && p !== null) {
    const mine = await store.spawnsOf({wallet: args.wallet, xAccountId: null}, p.pot.opensAt);
    const a = mine.find((s) => s.status === "active" && s.potDropId === p.pot.id && s.expiresAt > now) ?? null;
    if (a !== null && args.sessionWallet === args.wallet) active = publicSpawn(a, (await store.trail(a.id)).length);
    else if (a !== null) elsewhere = true;
    doneToday = (await store.personClaims({wallet: args.wallet, device: "", xAccount: null})).some((c) => c.dropId === p.pot.id);
  }
  if (!settings.enabled) blocked = "Sleigh drops are paused right now.";
  else if (p === null) blocked = "There's no sleigh pot today. Check back tomorrow.";
  else if (now >= p.spawnUntil) blocked = "Today's sleigh drops have finished. Try again tomorrow.";
  else if (args.wallet === null) blocked = "Connect your Solana wallet first.";
  else if (doneToday) blocked = "You've already found today's sleigh drop. Try again tomorrow.";
  else if (active !== null) blocked = null;
  else if (elsewhere) blocked = "You have a sleigh drop out in another browser. Finish it there, or wait for it to melt.";
  else if (p.left <= 0) blocked = "Every sleigh drop for today is taken or out right now. Try again later.";
  else if ((settings.requireX || settings.requireTweet) && !args.xSignedIn) blocked = settings.requireX ? "Verify your X account first." : "Sign in with X first: you'll post about $XMAS to claim.";
  else if (hold !== null && args.holding !== undefined) {
    const bal = await args.holding(args.wallet, hold.mint).catch(() => null);
    if (bal !== null && bal < BigInt(hold.minimum)) blocked = `Sleigh drops are for Christmas Coin holders with at least $${hold.minUsd ?? 20} worth. This wallet doesn't hold enough.`;
  }
  return {enabled: settings.enabled, settings: pub, pot: potView, blocked, doneToday, active};
}

/* --- spawn ------------------------------------------------------------------------------------- */

export interface SpawnDeps extends SleighDeps {
  readonly pickSpot: (origin: Point, ring: {minM: number; maxM: number}) => Promise<SpotResult>;
}

export const NO_SAFE_SPOT = "No safe spot near you right now. Try again from somewhere else, or later.";

/**
 * POST /api/sleigh/spawn: a sleigh drop for `wallet` (from the sleigh session), placed from one
 * fresh GPS reading. In order: the feature and today's pot; the reading; the IP and rate limits;
 * X (when required); one spawn at a time and one prize a day; the holder balance; wallet age; the
 * network; the spot; then, under a lock, the pot's room and the reservation.
 */
export async function spawnSleigh(wallet: string, body: unknown, deps: SpawnDeps): Promise<SleighOutcome<PublicSpawn>> {
  const {store} = deps;
  const now = Math.floor(deps.nowMs / 1000);
  const b = (body ?? {}) as Record<string, unknown>;
  await store.expireSpawns(now);
  const settings = await loadSettings(store);
  if (!settings.enabled) return no(409, "Sleigh drops are paused right now.");
  const p = await todaysPot(store, now);
  if (p === null) return no(409, "There's no sleigh pot today. Check back tomorrow.");
  const pot = p.pot;
  if (now >= p.spawnUntil) return no(409, "Today's sleigh drops have finished. Try again tomorrow.");
  if (p.left <= 0) return no(409, "Every sleigh drop for today is taken or out right now. Try again later.");

  const reading = parseOneReading(b.reading);
  if (reading === null) return no(400, "We need one location reading from this phone. Allow precise location and try again.");
  const bad = readingProblem(reading, deps.nowMs);
  if (bad !== null) return no(400, bad);

  // Rate limits: the IP first, then the wallet (spawn attempts are logged with the claim attempts).
  if (deps.ip === null) return no(403, GENERIC);
  const hash = ipHash(deps.root, deps.ip);
  const hour = now - 3_600;
  for (const [what, key] of [["ip", {ipHash: hash}], ["wallet", {wallet}]] as const) {
    const r = checkRate(what, await store.attemptCounts(key, hour));
    if (!r.ok) return fromFail(r);
  }
  const refuse = async (status: number, message: string, reason: string, counts = true, retry = false): Promise<SleighOutcome<never>> => {
    await logTry(deps, {dropId: pot.id, wallet, ok: false, reason: `spawn:${reason}`, failed: counts, readings: [reading]});
    deps.log?.(`xmas sleigh: spawn for ${wallet} refused: ${reason}`);
    return no(status, message, retry);
  };

  const xi = await xIdentity(deps, settings, now);
  if ("refuse" in xi) return xi.refuse.ok ? xi.refuse : refuse(xi.refuse.status, xi.refuse.message, "x", false, xi.refuse.retry);
  const x = xi.x;

  // One active spawn at a time, one prize a day, a few tries a day.
  const mine = await store.spawnsOf({wallet, xAccountId: x}, pot.opensAt);
  if (mine.some((s) => s.status === "active" && s.expiresAt > now)) return no(409, "You already have a sleigh drop waiting. Finish that one first.");
  if (mine.some((s) => s.status === "claimed" && s.potDropId === pot.id)) return no(409, "You've already found today's sleigh drop. Try again tomorrow.");
  const claims = await store.personClaims({wallet, device: "", xAccount: x});
  if (claims.some((c) => c.dropId === pot.id)) return no(409, "You've already found today's sleigh drop. Try again tomorrow.");
  if (mine.filter((s) => s.potDropId === pot.id).length >= MAX_SPAWNS_PER_DAY) return refuse(429, `You've asked for ${MAX_SPAWNS_PER_DAY} sleigh drops today. Try again tomorrow.`, "daily spawn cap", false);

  const hold = await holdCheck(deps, pot, wallet, x !== null);
  if (!hold.ok) return refuse(hold.status, hold.message, "not a holder", false, hold.retry);

  const w = await store.touchWallet(wallet, now);
  let age = checkWalletAge(w.firstSeenAt, w.firstTxAt, now);
  if (!age.ok && x === null) {
    const first = await deps.walletFirstTx(wallet, now - 30 * 60);
    if (typeof first === "number") {
      await store.setWalletFirstTx(wallet, first);
      age = checkWalletAge(w.firstSeenAt, first, now);
    }
    if (!age.ok) return refuse(age.status, age.message, age.reason, false);
  }

  // The network: no VPN/proxy, and the IP near the reading.
  const net = await deps.network(deps.ip);
  if (!net.ok) return no(503, waitFail(net.reason).message, true);
  const facts = net.facts[0] ?? null;
  if (net.relay == null) {
    for (const f of net.facts) {
      if (f.flagged !== null) return refuse(403, GENERIC, `6:${f.flagged}`);
      if (f.lat === null || f.lng === null || distanceM(reading, {lat: f.lat, lng: f.lng}) > MAX_IP_DISTANCE_M) return refuse(403, GENERIC, `7:${f.source} IP far from the reading`);
    }
  }

  // The spot.
  const spot = await deps.pickSpot(reading, {minM: settings.minDistanceM, maxM: settings.maxDistanceM});
  if (!spot.ok) return spot.reason === "unavailable" ? no(503, "The map of safe spots isn't answering just now. Try again in a minute.", true) : refuse(404, NO_SAFE_SPOT, "no safe spot", false);
  const nv = judgeSleighNetwork(deps.ip, net, {lat: spot.spot.lat, lng: spot.spot.lng, country: spot.country});
  if (!nv.ok) return refuse(403, GENERIC, nv.reason);

  // The reservation, under the pot's and the person's locks.
  const row: SpawnRow = {
    id: (deps.newId ?? randomUUID)(),
    wallet,
    xAccountId: x,
    potDropId: pot.id,
    lat: spot.spot.lat,
    lng: spot.spot.lng,
    radiusM: settings.claimRadiusM,
    country: spot.country,
    originLat: round100(reading.lat),
    originLng: round100(reading.lng),
    createdAt: now,
    expiresAt: Math.min(now + settings.timeLimitMin * 60, pot.expiresAt - 10 * 60),
    status: "active",
    claimId: null,
    updatedAt: now,
  };
  const keys = [`sleigh-pot:${pot.id}`, `wallet:${wallet}`, ...(x === null ? [] : [`x:${x}`])];
  const placed = await store.transaction(keys, async (tx) => {
    const room = pot.claimLimit - (await tx.liveClaimCount(pot.id)) - (await tx.activeSpawnCount(pot.id, now));
    if (room <= 0) return "full" as const;
    return (await tx.insertSpawn(row)) ? ("ok" as const) : ("busy" as const);
  });
  if (placed === "full") return no(409, "Every sleigh drop for today is taken or out right now. Try again later.");
  if (placed === "busy") return no(409, "You already have a sleigh drop waiting. Finish that one first.");
  await logTry(deps, {dropId: pot.id, wallet, ok: true, reason: "spawn:placed", failed: false, facts, readings: [reading]});
  // The first point of the walk.
  await store.addTrailPoint(row.id, {at: reading.at, lat: reading.lat, lng: reading.lng, accuracy: reading.accuracy});
  return {ok: true, value: publicSpawn(row, 1)};
}

/* --- track ------------------------------------------------------------------------------------- */

export const MAX_TRAIL = 300;

/** POST /api/sleigh/[id]/track: one reading of the walk. Warns (does not refuse) when too fast. */
export async function trackSleigh(spawnId: string, wallet: string, body: unknown, deps: {store: DropsStore; nowMs: number}): Promise<SleighOutcome<{count: number; warning: string | null; spawn: PublicSpawn}>> {
  const {store} = deps;
  const now = Math.floor(deps.nowMs / 1000);
  await store.expireSpawns(now);
  const s = await store.getSpawn(spawnId);
  if (s === null || s.wallet !== wallet) return no(404, "There's no sleigh drop here.");
  if (s.status === "expired") return no(410, "This sleigh drop melted. Try again tomorrow.");
  if (s.status !== "active") return no(409, "This sleigh drop is finished.");
  const r = parseOneReading((body as {reading?: unknown} | null)?.reading);
  if (r === null) return no(400, "That location reading wasn't readable.");
  const bad = readingProblem(r, deps.nowMs);
  if (bad !== null) return no(400, bad);
  const trail = await store.trail(s.id);
  if (trail.length >= MAX_TRAIL) return {ok: true, value: {count: trail.length, warning: null, spawn: publicSpawn(s, trail.length)}};
  const last = trail.at(-1);
  if (last !== undefined && r.at <= last.at) return {ok: true, value: {count: trail.length, warning: null, spawn: publicSpawn(s, trail.length)}};
  const point: TrailPoint = {at: r.at, lat: r.lat, lng: r.lng, accuracy: r.accuracy};
  await store.addTrailPoint(s.id, point);
  const settings = await loadSettings(store);
  const warning = last !== undefined && r.at - last.at >= 5_000 && stretchKmh(last, point) > settings.maxSpeedKmh ? WALK_TOO_FAST : null;
  return {ok: true, value: {count: trail.length + 1, warning, spawn: publicSpawn(s, trail.length + 1)}};
}

/* --- claim ------------------------------------------------------------------------------------- */

export interface SleighClaimDeps extends SleighDeps {
  readonly domain: string;
  readonly rp: RelyingParty;
  readonly verifyDevice?: typeof verifyDevice;
}

class Refused extends Error {
  constructor(readonly why: Fail) {
    super(why.reason);
  }
}

/**
 * POST /api/sleigh/[id]/claim: the drop claim checks against the spawn's point and radius, the walk
 * checks, then an ordinary claim queued on the pot (paid by the worker with `payout_sol`).
 */
export async function claimSleigh(spawnId: string, body: unknown, deps: SleighClaimDeps): Promise<SleighOutcome<{claimId: string; message: string}>> {
  const {store, nowMs} = deps;
  const now = Math.floor(nowMs / 1000);
  const b = (body ?? {}) as Record<string, unknown>;
  await store.expireSpawns(now);
  const spawn = /^[0-9a-f-]{36}$/.test(spawnId) ? await store.getSpawn(spawnId) : null;
  if (spawn === null) return no(404, "There's no sleigh drop here.");
  if (spawn.status === "expired" || spawn.status === "cancelled") return no(410, "This sleigh drop melted. Try again tomorrow.");
  if (spawn.status === "claimed") return no(409, "This sleigh drop has already been claimed.");
  const pot = await store.getDrop(spawn.potDropId);
  if (pot === null) return no(404, "This sleigh drop's pot is gone.");
  const settings = await loadSettings(store);
  if (settings.requireTweet && (spawn.tweetId ?? null) === null) return no(403, "Post about the coin on X and add the post's link before you claim.");
  const target = {lat: spawn.lat, lng: spawn.lng, radiusM: spawn.radiusM};

  const record = {wallet: null as string | null, device: null as string | null, readings: null as Reading[] | null, facts: null as IpFacts | null, inside: null as boolean | null, distance: null as number | null};
  const finish = (f: Fail | {ok: true; claimId: string}) =>
    logTry(deps, {
      dropId: pot.id,
      wallet: record.wallet,
      device: record.device,
      ok: f.ok,
      reason: f.ok ? "sleigh:queued" : `sleigh:${f.check}:${f.reason}`,
      failed: !f.ok && f.counts,
      facts: record.facts,
      readings: record.readings,
      claimId: f.ok ? f.claimId : null,
      inside: record.inside,
      distance: record.distance,
    });
  const refuse = async (f: Fail): Promise<SleighOutcome<never>> => {
    await finish(f);
    if (!f.ok) deps.log?.(`xmas sleigh: claim on ${spawn.id} refused at check ${f.check}: ${f.reason}`);
    return fromFail(f);
  };

  try {
    // 0. The pot is open; this spawn's own reservation counts as room.
    const reserved = await store.activeSpawnCount(pot.id, now);
    const open = checkDropOpen(pot, (await store.liveClaimCount(pot.id)) + Math.max(0, reserved - 1), now);
    if (!open.ok) return refuse(open);

    // 11 (first part): the IP.
    if (deps.ip === null) return refuse(fail(6, "no trustworthy client IP", "", 403, false));
    const ipRate = checkRate("ip", await store.attemptCounts({ipHash: ipHash(deps.root, deps.ip)}, now - 3_600));
    if (!ipRate.ok) return refuse(ipRate);

    const readings = parseReadings(b.readings);
    if (readings === null) return refuse(fail(8, "malformed readings", "We need three location readings from this phone. Allow precise location and try again.", 400, false));
    record.readings = readings;

    // 2. The wallet: a fresh sign-in for this sleigh drop, by the wallet it was made for.
    const signIn = await verifySignIn(store, {message: b.message, signature: b.signature, purpose: "claim", statement: sleighClaimStatement(spawn.id), domain: deps.domain, now});
    if (!signIn.ok) return refuse(fail(2, signIn.reason, signIn.reason, 401));
    const wallet = signIn.wallet;
    record.wallet = wallet;
    if (wallet !== spawn.wallet) return refuse(fail(2, "another wallet", "This sleigh drop was made for another wallet.", 403));

    // 2b. The phone's passkey (optional, as for drops).
    let device = `wallet:${wallet}`;
    if (b.passkey !== undefined && b.passkey !== null) {
      const dev = await (deps.verifyDevice ?? verifyDevice)(store, deps.rp, b.passkey, now);
      if (!dev.ok) return refuse(fail(5, `passkey: ${dev.reason}`, dev.reason, 401));
      device = dev.deviceId;
    }
    record.device = device;

    // 11 (second part): the wallet and the phone.
    for (const [what, key] of [["wallet", {wallet}], ["device", {device}]] as const) {
      const r = checkRate(what, await store.attemptCounts(key, now - 3_600));
      if (!r.ok) return refuse(r);
    }

    // 4a. X: when required, verified and the same account the spawn was made with.
    const xi = await xIdentity(deps, settings, now);
    if ("refuse" in xi) return refuse(fail(4, "x", xi.refuse.ok ? "" : xi.refuse.message, xi.refuse.ok ? 403 : xi.refuse.status, false));
    const x = xi.x;
    if (spawn.xAccountId !== null && x !== spawn.xAccountId) return refuse(fail(4, "x changed", "Claim with the X account you asked for this sleigh drop with.", 403, false));

    // 4. Wallet age (a verified X stands in for it).
    const w = await store.touchWallet(wallet, now);
    let age = checkWalletAge(w.firstSeenAt, w.firstTxAt, now);
    if (!age.ok && x === null) {
      const first = await deps.walletFirstTx(wallet, now - 30 * 60);
      if (typeof first === "number") {
        await store.setWalletFirstTx(wallet, first);
        age = checkWalletAge(w.firstSeenAt, first, now);
      }
      if (!age.ok) return refuse(age);
    }

    // 4b. The holder condition, at this moment.
    const hold = await holdCheck(deps, pot, wallet, x !== null);
    if (!hold.ok) return refuse(hold.retry ? waitFail(hold.message) : fail(4, "conditions: not a holder", hold.message, hold.status, false));

    // 3 and 5. One prize per wallet, phone and X account per pot; the daily limits.
    const mine = await store.personClaims({wallet, device, xAccount: x});
    if (mine.some((c) => c.dropId === pot.id && c.wallet === wallet)) return refuse(fail(3, "wallet already claimed", "You've already found today's sleigh drop.", 409));
    const limits = checkPersonLimits(pot, {wallet, device, x}, mine, now);
    if (!limits.ok) return refuse(limits);

    // 6-7. The network.
    const net = await deps.network(deps.ip);
    if (!net.ok) return refuse(waitFail(net.reason));
    record.facts = net.facts[0] ?? null;
    const nv = judgeSleighNetwork(deps.ip, net, {lat: spawn.lat, lng: spawn.lng, country: spawn.country});
    if (!nv.ok) return refuse(fail(Number(nv.reason.split(":")[0]) || 6, nv.reason, ""));

    // 8. GPS inside the spawn's circle; 9. GPS looks real.
    const here = centroid(readings);
    record.distance = distanceM(target, here);
    record.inside = readings.every((r) => distanceM(target, r) <= target.radiusM + GPS_GRACE_M);
    const inside = checkGpsInside(target, readings, nowMs);
    if (!inside.ok) return refuse(inside);
    const real = checkGpsReal(readings, (net.relay ?? null) === null ? net.facts : []);
    if (!real.ok) return refuse(real);

    // The walk.
    const walk = checkWalk({
      origin: {lat: spawn.originLat, lng: spawn.originLng},
      spot: target,
      startedAtMs: spawn.createdAt * 1000,
      trail: await store.trail(spawn.id),
      arrival: readings,
      maxSpeedKmh: settings.maxSpeedKmh,
    });
    if (!walk.ok) return refuse(fail(13, `walk: ${walk.reason}`, walk.message, 403, walk.tooFast));

    // 10. Impossible travel against the wallet's and the phone's last claims.
    const last = await lastClaims(store, mine, wallet, device);
    const travel = checkTravel(target, last, now);
    if (!travel.ok) return refuse(travel);

    // Commit: the spawn still active, limits again, the claim queued on the pot.
    const claimId = (deps.newId ?? randomUUID)();
    const keys = [`sleigh-pot:${pot.id}`, `drop:${pot.id}`, `wallet:${wallet}`, `device:${device}`, `spawn:${spawn.id}`, ...(x === null ? [] : [`x:${x}`])];
    await store.transaction(keys, async (tx) => {
      const fresh = await tx.getSpawn(spawn.id);
      if (fresh === null || fresh.status !== "active" || fresh.expiresAt <= now) throw new Refused(fail(0, "spawn not active", "This sleigh drop melted. Try again tomorrow.", 410, false));
      const again = checkPersonLimits(pot, {wallet, device, x}, await tx.personClaims({wallet, device, xAccount: x}), now);
      if (!again.ok) throw new Refused(again);
      const row: ClaimRow = {
        id: claimId,
        dropId: pot.id,
        groupId: pot.groupId,
        wallet,
        xAccount: x,
        device,
        status: "queued",
        reason: null,
        createdAt: now,
        updatedAt: now,
        paidSig: null,
        network: record.facts?.asn ?? null,
        coarseLat: coarse(here.lat),
        coarseLng: coarse(here.lng),
        holdRequired: hold.value,
      };
      if (!(await tx.insertClaim(row))) throw new Refused(fail(5, "unique index refused the claim", "You've already found today's sleigh drop.", 409));
      if (!(await tx.setSpawnStatus(spawn.id, ["active"], "claimed", claimId, now))) throw new Refused(fail(0, "spawn changed", "This sleigh drop melted. Try again tomorrow.", 410, false));
    });
    await finish({ok: true, claimId});
    return {ok: true, value: {claimId, message: "On its way: about 3 minutes."}};
  } catch (e) {
    if (e instanceof Refused) return refuse(e.why);
    deps.log?.(`xmas sleigh: claim on ${spawn.id} failed: ${(e as Error).message}`);
    return refuse(waitFail("server error"));
  }
}

async function lastClaims(store: DropsStore, mine: readonly ClaimRow[], wallet: string, device: string): Promise<PastClaim[]> {
  const picks = [mine.find((c) => c.wallet === wallet), mine.find((c) => c.device === device)].filter((c): c is ClaimRow => c !== undefined);
  const out: PastClaim[] = [];
  for (const c of picks) {
    const d = await store.getDrop(c.dropId);
    // A sleigh pot has no place of its own: its claims' rounded fixes stand in.
    if (d !== null && d.type === "sleigh_pot") {
      if (c.coarseLat !== null && c.coarseLng !== null) out.push({lat: c.coarseLat, lng: c.coarseLng, radiusM: 100, at: c.createdAt});
    } else if (d !== null) out.push({lat: d.lat, lng: d.lng, radiusM: d.radiusM, at: c.createdAt});
  }
  return out;
}

/** For the team's live map: active spawns rounded to about 100 m. */
export async function liveSpawnPoints(store: DropsStore, now: number): Promise<{lat: number; lng: number; expiresAt: number}[]> {
  return (await store.activeSpawns(now)).map((s) => ({lat: round100(s.lat), lng: round100(s.lng), expiresAt: s.expiresAt}));
}

export {DAY_SECS};
