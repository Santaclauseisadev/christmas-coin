/**
 * A claim, end to end on the server. The phone only collects: the code it scanned, a signed sign-in
 * message, optionally a passkey assertion, and three GPS readings. Every decision is made here, in
 * this order:
 *
 *   0. the drop is open and has claims left;   11. rate limit per IP (before anything costly);
 *   1. the code;  2. wallet ownership;  2b. the phone's passkey (optional);
 *   11. rate limits per wallet and phone;  3. one claim per wallet;  4a. X (optional);
 *   4. wallet age (or a verified X);  4b. the drop's conditions;  5. per-person limits;  6-7. network (VPN/proxy/Tor/hosting; country; within 500 km);
 *   8. GPS inside the radius;  9. GPS looks real and agrees with the network;  10. impossible travel.
 *
 * Then, in one transaction with the people involved locked, the limits are checked again, a
 * single-use code is spent and the claim is queued for the payout worker.
 *
 * Prizes: a place with several prizes has one row (one on-chain `Drop`) per prize. A claim on any
 * of them is a claim on the place: its lead row (prize 0) carries the code, the checks run once,
 * the person may claim the place once, and the place is full only when every prize is. The claimer
 * chooses ONE prize (`prize` in the body, the prize's row id); under the lock it must still be live
 * with room, and the claim is queued on that row.
 *
 * What is stored, and for how long (the claim page and /privacy say so before location is asked):
 *   - every attempt: time, drop, IP address and a keyed hash of it, the passkey id and wallet (once
 *     proven), the outcome and reason, the GPS readings, the IP's country, location and network, and
 *     the distance from the drop. After 30 days `reduceAttemptPrivacy` drops the IP, its hash, the
 *     readings and the IP location, keeping only inside/outside and a distance band;
 *   - a successful claim: wallet, passkey id, X account id (if used), network (ASN), the fix rounded to about 100 m (for the
 *     team's map), and its payout status.
 */
import {NO_PRICE, withHoldFloor, type HoldFloor} from "./price";
import {randomUUID} from "node:crypto";
import {claimStatement, verifySignIn} from "./auth";
import {
  checkDropOpen,
  checkGpsInside,
  checkGpsReal,
  checkPersonLimits,
  checkRate, ipLimitsFor,
  checkTravel,
  checkWalletAge,
  GPS_GRACE_M,
  fail,
  parseReadings,
  waitFail,
  type Fail,
  type PastClaim,
  type Reading,
} from "./checks";
import {checkRotatingCode, hashCode, isSingleUseShape} from "./codes";
import {ipHash, openCodeSecret} from "./crypto";
import {centroid, coarse, distanceM} from "./geo";
import {judgeNetwork, type IpFacts, type NetworkFacts} from "./network";
import {verifyDevice, type RelyingParty} from "./passkeys";
import {isLead, placeRows, type ClaimRow, type DropRow, type DropsStore} from "./store";
import {judgeX, type XFacts} from "./x";
import {checkConditions, hasConditions} from "./conditions";

export interface ClaimDeps {
  readonly store: DropsStore;
  readonly nowMs: number;
  /** The Drops root secret (`config.dropsRootSecret`). */
  readonly root: Buffer;
  /** The domain sign-in messages must name. */
  readonly domain: string;
  readonly rp: RelyingParty;
  /** The claimer's IP (`ip.claimerIp`), or null when none could be trusted. */
  readonly ip: string | null;
  /** The signed-in X account (the sealed X sign-in cookie), if any. */
  readonly xSession: {readonly id: string; readonly token: string} | null;
  readonly network: (ip: string) => Promise<NetworkFacts>;
  readonly xFacts: (token: string, id: string) => Promise<XFacts | {error: string}>;
  /** The oldest transaction time found at or before `cutoff`, null if none, "error" if unknown. */
  readonly walletFirstTx: (wallet: string, cutoff: number) => Promise<number | null | "error">;
  /** A wallet's balance of a token now (raw), for "hold" conditions checked at claim; null if unknown. */
  readonly holding?: (wallet: string, mint: string) => Promise<bigint | null>;
  /** Takes a creation's holder snapshot if it hasn't been yet (snapshot "hold" conditions). */
  readonly takeSnapshot?: (groupId: string) => Promise<void>;
  /** "at least 1,000 XMAS", for a hold condition's messages. */
  readonly holdLabel?: (mint: string, minimum: string) => Promise<string>;
  /** The $20 holding floor (`price.ts`); absent: the drop's stored minimum alone. */
  readonly holdFloor?: HoldFloor;
  /** Defaults to the real WebAuthn check; tests may replace it. */
  readonly verifyDevice?: typeof verifyDevice;
  readonly newId?: () => string;
  readonly log?: (line: string) => void;
}

export type ClaimResult =
  | {
      ok: true;
      status: 200;
      claimId: string;
      claimStatus: "queued";
      message: string;
      x: "verified" | "unverified" | "none";
      /** On a place with several prizes: the one this claim won. */
      prize?: {mint: string; amountPerClaim: string};
    }
  | {ok: false; status: number; message: string; retry: boolean};

class Refused extends Error {
  constructor(readonly why: Fail) {
    super(why.reason);
  }
}

const HOUR = 3_600;

/**
 * The place as the open check sees it: the lead row, with every prize's limit and live claims
 * added up, so it is full only when they all are. A one-prize place is just its row.
 */
async function placeCount(store: DropsStore, lead: DropRow, rows: readonly DropRow[]): Promise<{place: DropRow; live: number}> {
  if (rows.length === 1) return {place: lead, live: await store.liveClaimCount(lead.id)};
  let limit = 0;
  let live = 0;
  for (const r of rows) {
    if (r.status !== "active") continue;
    limit += r.claimLimit;
    live += Math.min(r.claimLimit, await store.liveClaimCount(r.id));
  }
  return {place: {...lead, claimLimit: limit}, live};
}

export async function submitClaim(dropId: string, body: unknown, deps: ClaimDeps): Promise<ClaimResult> {
  const {store, nowMs} = deps;
  const now = Math.floor(nowMs / 1000);
  const b = (body ?? {}) as Record<string, unknown>;

  const asked = /^\d{1,20}$/.test(dropId) ? await store.getDrop(dropId) : null;
  if (asked === null) return {ok: false, status: 404, message: "There's no drop here.", retry: false};
  // A sleigh pot is only claimed through a sleigh drop (`sleigh-flow.ts`), never directly.
  if (asked.type === "sleigh_pot") return {ok: false, status: 404, message: "There's no drop here.", retry: false};
  // The place's prizes (one row each); every check below is on the place's lead row.
  const pots = await placeRows(store, asked);
  const drop = pots.find(isLead) ?? asked;
  const potIds = new Set(pots.map((r) => r.id));
  // With several prizes, the one the claimer chose.
  const chosen = pots.length > 1 ? (pots.find((r) => r.id === b.prize) ?? null) : asked;

  // What the attempt log records, filled in as the checks learn it.
  const record = {
    wallet: null as string | null,
    device: null as string | null,
    hash: deps.ip === null ? null : ipHash(deps.root, deps.ip),
    readings: null as Reading[] | null,
    facts: null as IpFacts | null,
    inside: null as boolean | null,
    distance: null as number | null,
  };

  const finish = async (outcome: Fail | {ok: true; claimId: string}): Promise<void> => {
    await store
      .logAttempt({
        at: now,
        dropId: drop.id,
        ip: deps.ip,
        ipHash: record.hash,
        device: record.device,
        wallet: record.wallet,
        ok: outcome.ok,
        reason: outcome.ok ? "queued" : outcome.check === 0 && outcome.wait ? outcome.reason : `${outcome.check}:${outcome.reason}`,
        failed: !outcome.ok && outcome.counts,
        gps: record.readings === null ? null : JSON.stringify(record.readings),
        ipCountry: record.facts?.country ?? null,
        ipLat: record.facts?.lat ?? null,
        ipLng: record.facts?.lng ?? null,
        ipAsn: record.facts?.asn ?? null,
        inside: record.inside,
        distanceM: record.distance,
        claimId: outcome.ok ? outcome.claimId : null,
      })
      .catch(() => undefined);
    if (!outcome.ok) deps.log?.(`xmas drops: claim on ${drop.id} refused at check ${outcome.check}: ${outcome.reason}`);
  };
  const refuse = async (f: Fail): Promise<ClaimResult> => {
    await finish(f);
    return {ok: false, status: f.status, message: f.message, retry: f.wait === true};
  };

  try {
    // 0. The drop itself (with several prizes, full only when every prize is).
    const count = await placeCount(store, drop, pots);
    const open = checkDropOpen(count.place, count.live, now);
    if (!open.ok) return refuse(open);
    if (chosen === null) return refuse(fail(0, "no prize chosen", "Choose which prize you want.", 400, false));

    // 11 (first part): the IP, before anything that costs a lookup or could be brute-forced.
    if (deps.ip === null || record.hash === null) return refuse(fail(6, "no trustworthy client IP", "", 403, false));
    const ipRate = checkRate("ip", await store.attemptCounts({ipHash: record.hash}, now - HOUR), ipLimitsFor(drop.tier));
    if (!ipRate.ok) return refuse(ipRate);

    const readings = parseReadings(b.readings);
    if (readings === null) return refuse(fail(8, "malformed readings", "We need three location readings from this phone. Allow precise location and try again.", 400, false));
    record.readings = readings;

    // 1. The code.
    let codeHash: string | null = null;
    if (drop.type === "location_code") {
      const code = typeof b.code === "string" ? b.code : "";
      if (code === "") return refuse(fail(1, "no code", "This drop needs the code from the spot. Scan it there.", 400));
      if (drop.codeKind === "rotating") {
        const secret = drop.rotatingSecret === null ? null : openCodeSecret(deps.root, drop.id, drop.rotatingSecret);
        if (secret === null) return refuse(waitFail("rotating secret unreadable"));
        if (!checkRotatingCode(secret, code, now)) return refuse(fail(1, "wrong or expired rotating code", "That code isn't valid any more. Scan the code at the drop again."));
      } else {
        if (!isSingleUseShape(code)) return refuse(fail(1, "malformed single-use code", "That code isn't valid for this drop."));
        codeHash = hashCode(code);
        const used = await store.codeUsed(drop.id, codeHash);
        if (used === null) return refuse(fail(1, "unknown single-use code", "That code isn't valid for this drop."));
        if (used) return refuse(fail(1, "single-use code already used", "That code has already been used.", 409));
      }
    }

    // 2. Wallet ownership: a fresh, single-use sign-in for this drop.
    const signIn = await verifySignIn(store, {message: b.message, signature: b.signature, purpose: "claim", statement: claimStatement(asked.id), domain: deps.domain, now});
    if (!signIn.ok) return refuse(fail(2, signIn.reason, signIn.reason, 401));
    const wallet = signIn.wallet;
    record.wallet = wallet;

    // 2b. The phone, when it brings a passkey: it signs a fresh challenge. Optional: wallet apps'
    // own browsers on iPhone can't make passkeys, and most claims come
    // through them. Without one, the wallet stands in for the phone (`wallet:<address>`), so the
    // per-phone limits become per-wallet; the X, network and location checks are unchanged.
    let device: string;
    if (b.passkey === undefined || b.passkey === null) device = `wallet:${wallet}`;
    else {
      const dev = await (deps.verifyDevice ?? verifyDevice)(store, deps.rp, b.passkey, now);
      if (!dev.ok) return refuse(fail(5, `passkey: ${dev.reason}`, dev.reason, 401));
      device = dev.deviceId;
    }
    record.device = device;

    // 11 (second part): the wallet and the phone.
    for (const [what, key] of [["wallet", {wallet}], ["device", {device}]] as const) {
      const r = checkRate(what, await store.attemptCounts(key, now - HOUR));
      if (!r.ok) return refuse(r);
    }

    // 3. One claim per wallet per place (the program's ClaimRecord enforces it on chain too).
    const byWallet = await store.personClaims({wallet, device: "", xAccount: null});
    if (byWallet.some((c) => potIds.has(c.dropId) && c.wallet === wallet)) return refuse(fail(3, "wallet already claimed", "This wallet has already claimed this drop.", 409));

    // 4a. X, optional: a verified account becomes the person's identity for the limits.
    let x: string | null = null;
    let xState: "verified" | "unverified" | "none" = "none";
    if (deps.xSession !== null) {
      const facts = await deps.xFacts(deps.xSession.token, deps.xSession.id);
      if ("error" in facts) deps.log?.(`xmas drops: X check unavailable (${facts.error}); claim goes on without X`);
      else {
        const v = judgeX(facts, now);
        if (v.kind === "verified") {
          x = v.id;
          xState = "verified";
        } else xState = "unverified";
      }
    }

    // 4. Wallet age: 30 minutes from its first transaction or first sign-in here. A verified X
    // account (30+ days, 10+ followers) stands in for it: a freshly made wallet is then fine, as the
    // X account, not the wallet, is the person's identity for the limits.
    const w = await store.touchWallet(wallet, now);
    let age = checkWalletAge(w.firstSeenAt, w.firstTxAt, now);
    if (!age.ok && xState !== "verified") {
      const first = await deps.walletFirstTx(wallet, now - 30 * 60);
      if (typeof first === "number") {
        await store.setWalletFirstTx(wallet, first);
        age = checkWalletAge(w.firstSeenAt, first, now);
      }
    }
    if (!age.ok && xState !== "verified") return refuse(age);

    // 4b. The drop's conditions (fixed when the drop was made): all must pass.
    const cond = await store.getConditions(drop.groupId);
    let holdRequired: string | null = null;
    if (cond !== null && hasConditions(cond.conditions)) {
      const floored = await withHoldFloor(cond.conditions, deps.holdFloor);
      if (!floored.ok) return refuse(waitFail(NO_PRICE));
      const c = floored.conditions;
      holdRequired = floored.required;
      let snapshotAt = cond.snapshotAt;
      if (c.hold?.mode === "snapshot" && snapshotAt === null && deps.takeSnapshot !== undefined) {
        await deps.takeSnapshot(drop.groupId).catch(() => {});
        snapshotAt = (await store.getConditions(drop.groupId))?.snapshotAt ?? null;
      }
      const facts = {
        inSnapshot: c.hold?.mode === "snapshot" ? (snapshotAt === null ? null : await store.isEligible(drop.groupId, "snapshot", wallet)) : null,
        // The balance now, in either mode: holding is checked at the moment of the claim too.
        balance: c.hold ? ((await deps.holding?.(wallet, c.hold.mint)) ?? null) : null,
        xVerified: xState === "verified",
        onAllowlist: c.allowlist ? await store.isEligible(drop.groupId, "allow", wallet) : true,
      };
      const label = c.hold === null ? "" : ((await deps.holdLabel?.(c.hold.mint, c.hold.minimum).catch(() => null)) ?? `at least ${c.hold.minimum} of ${c.hold.mint.slice(0, 4)}…`);
      const verdict = checkConditions(c, facts, label);
      if (!verdict.ok) return refuse(verdict.wait ? waitFail(verdict.reason) : fail(4, `conditions: ${verdict.reason}`, verdict.reason, 403, false));
    }

    // 5. Per-person limits.
    const who = {wallet, device, x};
    const mine = await store.personClaims({wallet, device, xAccount: x});
    const limits = checkPersonLimits(drop, who, mine, now, potIds);
    if (!limits.ok) return refuse(limits);

    // 6-7. The network. A service that is down makes the claim wait, never pass.
    const net = await deps.network(deps.ip);
    if (!net.ok) return refuse(waitFail(net.reason));
    record.facts = net.facts[0] ?? null;
    const verdict = judgeNetwork(deps.ip, net.facts, drop, net.relay ?? null);
    if (!verdict.ok) return refuse(fail(verdict.check, verdict.reason, ""));

    // 8. GPS inside the radius.
    const here = centroid(readings);
    record.distance = distanceM(drop, here);
    record.inside = readings.every((r) => distanceM(drop, r) <= drop.radiusM + GPS_GRACE_M);
    const inside = checkGpsInside(drop, readings, nowMs);
    if (!inside.ok) return refuse(inside);

    // 9. GPS looks real and agrees with the network.
    // A Private Relay exit may be in another city of the country, so it is not a place to compare with.
    const real = checkGpsReal(readings, (net.relay ?? null) === null ? net.facts : []);
    if (!real.ok) return refuse(real);

    // 10. Impossible travel against the wallet's and the phone's last claims.
    const last = await lastClaims(store, mine, wallet, device);
    const travel = checkTravel(drop, last, now);
    if (!travel.ok) return refuse(travel);

    // Commit: limits again under lock, the code spent, the claim queued -- together or not at all.
    const claimId = (deps.newId ?? randomUUID)();
    const keys = [`drop:${drop.id}`, `wallet:${wallet}`, `device:${device}`, ...(x === null ? [] : [`x:${x}`])];
    let won: DropRow = drop;
    await store.transaction(keys, async (tx) => {
      const counted = await placeCount(tx, drop, pots);
      const again = checkDropOpen(counted.place, counted.live, now);
      if (!again.ok) throw new Refused(again);
      if (pots.length > 1) {
        // The chosen prize, live and with room now (another claim may have taken its last one).
        if (chosen.status !== "active" || (await tx.liveClaimCount(chosen.id)) >= chosen.claimLimit) {
          throw new Refused(fail(0, "prize gone", "That prize has just run out. Choose another.", 409, false));
        }
        won = chosen;
      }
      const limitsAgain = checkPersonLimits(drop, who, await tx.personClaims({wallet, device, xAccount: x}), now, potIds);
      if (!limitsAgain.ok) throw new Refused(limitsAgain);
      if (codeHash !== null && !(await tx.consumeCode(drop.id, codeHash, claimId, now))) {
        throw new Refused(fail(1, "single-use code taken by a concurrent claim", "That code has already been used.", 409));
      }
      const row: ClaimRow = {
        id: claimId,
        dropId: won.id,
        groupId: drop.groupId,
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
        holdRequired,
      };
      if (!(await tx.insertClaim(row))) throw new Refused(fail(5, "unique index refused the claim", "You've already claimed this drop.", 409));
    });
    await finish({ok: true, claimId});
    return {
      ok: true,
      status: 200,
      claimId,
      claimStatus: "queued",
      message: "On its way: about 3 minutes.",
      x: xState,
      ...(pots.length > 1 ? {prize: {mint: won.mint, amountPerClaim: won.amountPerClaim}} : {}),
    };
  } catch (e) {
    if (e instanceof Refused) return refuse(e.why);
    deps.log?.(`xmas drops: claim on ${drop.id} failed: ${(e as Error).message}`);
    return refuse(waitFail("server error"));
  }
}

/** The places of the wallet's and the phone's most recent claims. */
async function lastClaims(store: DropsStore, mine: readonly ClaimRow[], wallet: string, device: string): Promise<PastClaim[]> {
  const picks = [mine.find((c) => c.wallet === wallet), mine.find((c) => c.device === device)].filter((c): c is ClaimRow => c !== undefined);
  const out: PastClaim[] = [];
  const seen = new Map<string, DropRow | null>();
  for (const c of picks) {
    if (!seen.has(c.dropId)) seen.set(c.dropId, await store.getDrop(c.dropId));
    const d = seen.get(c.dropId);
    // A sleigh pot has no place of its own (0, 0): the claim's rounded fix stands in for it.
    if (d && d.type === "sleigh_pot") {
      if (c.coarseLat !== null && c.coarseLng !== null) out.push({lat: c.coarseLat, lng: c.coarseLng, radiusM: 100, at: c.createdAt});
    } else if (d) out.push({lat: d.lat, lng: d.lng, radiusM: d.radiusM, at: c.createdAt});
  }
  return out;
}

/**
 * The 30-day privacy reduction, for the worker to call daily: attempts
 * older than 30 days lose their IP, IP hash, raw GPS and IP location; inside/outside and a distance
 * band stay. Returns how many rows were reduced.
 */
export const RETENTION_SECS = 30 * 86_400;
export function reduceAttemptPrivacy(store: DropsStore, nowSecs = Math.floor(Date.now() / 1000)): Promise<number> {
  return store.reduceAttempts(nowSecs - RETENTION_SECS, nowSecs);
}
