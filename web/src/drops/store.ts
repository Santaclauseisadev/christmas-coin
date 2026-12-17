/**
 * Where drops live: Postgres (`DATABASE_URL`), or memory in development and tests. In production
 * without a database there is no store, and every drops route answers 503 (at request time; a build
 * needs no database). Tables are created on first use (`schema.ts`).
 *
 * Times are unix seconds. Wallets and mints are base58. Every write two requests could race on (a
 * single-use code, one claim per wallet per place) is a single statement or runs inside
 * `transaction`, which takes advisory locks on the people involved.
 *
 * One creation ("a drop" to the people claiming) is a group of rows sharing `groupId`: one row per
 * place and prize, each its own on-chain `Drop`. Prize 0 of a place is its lead row: its id is the
 * public `/d/<id>`, and it carries the place's codes.
 */
import {Pool, type PoolClient, type QueryResultRow} from "pg";
import {distanceBand} from "./geo";
import {DROPS_SCHEMA} from "./schema";

/** `closed`: closed on chain and what was left taken back (the `Drop` account is gone). */
export type DropStatus = "pending" | "active" | "paused" | "abandoned" | "closed";
export type ClaimStatus = "queued" | "held" | "paid" | "rejected";
/** `sleigh_pot`: a day's sleigh pot (no place of its own; never listed or claimed directly). */
export type DropType = "location_code" | "location_only" | "sleigh_pot";
export const SLEIGH_POT: DropType = "sleigh_pot";
export const isSleighPot = (d: Pick<DropRow, "type">): boolean => d.type === "sleigh_pot";
export type CodeKind = "rotating" | "single_use";

/**
 * The review tier the payout worker reads: "team" for ordinary drops (strict cluster review),
 * "event" for crowd venues where many claimers share one Wi-Fi network (looser review), or
 * "sleigh" for the daily sleigh pots (claims from everywhere: no network or burst rule).
 */
export type DropTier = "team" | "event" | "sleigh";
export const DEFAULT_TIER: DropTier = "team";

export interface DropRow {
  /** The on-chain `drop_id`, decimal. Also the public id in `/d/<id>`. Never reused. */
  readonly id: string;
  /** Every place and prize created together share a group: "a drop" to the claimer. */
  readonly groupId: string;
  /** This place's position in its group. */
  readonly place: number;
  /**
   * Which of the place's prizes this row pays: every place has one row per prize, each its own
   * on-chain `Drop`. 0 is the place's lead row. Absent: 0.
   */
  readonly asset?: number;
  readonly pubkey: string;
  /** The admin wallet that funded it (and alone can end or close it on chain). */
  readonly creator: string;
  readonly mint: string;
  readonly tokenProgram: string;
  readonly tier: string;
  readonly type: DropType;
  readonly codeKind: CodeKind | null;
  readonly title: string;
  readonly lat: number;
  readonly lng: number;
  readonly radiusM: number;
  readonly country: string;
  readonly amountPerClaim: string;
  readonly claimLimit: number;
  readonly opensAt: number;
  readonly expiresAt: number;
  /** A verified X account may collect every place of the group (else one place per person). */
  readonly allowXMulti?: boolean;
  /** Sealed (`crypto.ts`); never sent to a client. */
  readonly rotatingSecret: string | null;
  readonly bufferPerClaim: string;
  readonly status: DropStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** The drop's picture (a public Vercel Blob URL), its map pin and NFT image; null: none. */
  readonly imageUrl?: string | null;
}

/** The row's prize index (0 for the place's lead row). */
export const assetOf = (d: Pick<DropRow, "asset">): number => d.asset ?? 0;
export const isLead = (d: Pick<DropRow, "asset">): boolean => assetOf(d) === 0;

/** Every row of the same place (its prizes), lead first; just the row itself for a one-prize place. */
export async function placeRows(store: Pick<DropsStore, "dropsByGroup">, d: DropRow): Promise<DropRow[]> {
  const same = (await store.dropsByGroup(d.groupId)).filter((r) => r.place === d.place);
  const lead = isLead(d) ? d : (same.find(isLead) ?? d);
  const all = [lead, ...same.filter((r) => assetOf(r) > 0 && r.id !== lead.id)];
  if (!all.some((r) => r.id === d.id)) all.push(d);
  return all.sort((a, b) => assetOf(a) - assetOf(b));
}

/** A creation's claim conditions (`conditions.ts`), stored once and never changed. */
export interface ConditionsRow {
  readonly groupId: string;
  readonly conditions: import("./conditions").PublicConditions;
  /** When the holder snapshot was taken (snapshot mode); null until then. */
  readonly snapshotAt: number | null;
}

export type EligibleList = "allow" | "snapshot";

/** An NFT drop's collection (one per creation) and its permanent metadata. */
export interface NftRow {
  readonly groupId: string;
  readonly collection: string;
  /** The collection's keypair, sealed: it signs the creation, which may be rebuilt. */
  readonly collectionSecret: string;
  readonly name: string;
  readonly imageUri: string;
  readonly metadataUri: string;
  readonly createdAt: number;
}

export interface ClaimRow {
  readonly id: string;
  readonly dropId: string;
  readonly groupId: string;
  readonly wallet: string;
  /** The verified X account id the claim was made with, if any. */
  readonly xAccount?: string | null;
  readonly device: string;
  readonly status: ClaimStatus;
  readonly reason: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly paidSig: string | null;
  /** The claimer's network (ASN), for the payout review's cluster check. */
  readonly network: string | null;
  /** The GPS fix rounded to about 100 m, for the team's map. */
  readonly coarseLat: number | null;
  readonly coarseLng: number | null;
  /** The hold token amount (raw) the claim needed when made ($20 worth then); the payout re-checks it. */
  readonly holdRequired?: string | null;
}

export interface AttemptRow {
  readonly at: number;
  readonly dropId: string | null;
  readonly ip: string | null;
  readonly ipHash: string | null;
  readonly device: string | null;
  readonly wallet: string | null;
  readonly ok: boolean;
  /** Internal reason code, e.g. "6:proxycheck: vpn" or "wait:proxycheck unreachable". */
  readonly reason: string;
  /** Counts toward the lockout (a real failure, not "wait"). */
  readonly failed: boolean;
  readonly gps: string | null;
  readonly ipCountry: string | null;
  readonly ipLat: number | null;
  readonly ipLng: number | null;
  readonly ipAsn: string | null;
  readonly inside: boolean | null;
  readonly distanceM: number | null;
  /** Set by the 30-day reduction in place of `distanceM`. */
  readonly distanceBand?: string | null;
  readonly claimId: string | null;
}

export interface DeviceRow {
  /** The passkey's credential id, base64url. */
  readonly id: string;
  /** COSE public key, base64url. */
  readonly publicKey: string;
  readonly counter: number;
  readonly transports: readonly string[];
  readonly createdAt: number;
  readonly lastUsedAt: number | null;
}

export interface WalletRow {
  readonly wallet: string;
  /** First sign-in here. */
  readonly firstSeenAt: number;
  /** The oldest transaction found on chain (a lower bound on the wallet's age), if looked up. */
  readonly firstTxAt: number | null;
}

export interface PushSubRow {
  readonly endpoint: string;
  readonly wallet: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly createdAt: number;
}

export type SpawnStatus = "active" | "claimed" | "expired" | "cancelled";

/** A personal sleigh drop: a spot near one wallet, paid from a daily pot if reached in time. */
export interface SpawnRow {
  readonly id: string;
  readonly wallet: string;
  /** The verified X account it was made with, if any. */
  readonly xAccountId: string | null;
  /** The day's pot (a `sleigh_pot` drop row) that pays it and holds one claim for it. */
  readonly potDropId: string;
  readonly lat: number;
  readonly lng: number;
  readonly radiusM: number;
  /** The spot's country (two letters), when OpenStreetMap said; claims must come from an IP there. */
  readonly country: string | null;
  /** Where the person stood when asking, rounded to about 100 m. */
  readonly originLat: number;
  readonly originLng: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly status: SpawnStatus;
  readonly claimId: string | null;
  readonly updatedAt: number;
  /** The X post the holder made about the coin (`tweet.ts`), once it passed; null before. */
  readonly tweetId?: string | null;
  readonly tweetAt?: number | null;
}

/** One GPS reading on the walk; `at` is the reading's own time in milliseconds. */
export interface TrailPoint {
  readonly at: number;
  readonly lat: number;
  readonly lng: number;
  readonly accuracy: number;
}

export interface AttemptKey {
  readonly ipHash?: string;
  readonly device?: string;
  readonly wallet?: string;
}

export interface Person {
  readonly wallet: string;
  readonly device: string;
  /** A verified X account id, or null. */
  readonly xAccount?: string | null;
}

/** Most push subscriptions kept per wallet (phones and browsers); the oldest go first. */
export const MAX_PUSH_SUBS_PER_WALLET = 5;

/** What `paidTotals` returns. `amount` is the raw base-unit sum, as a decimal string. */
export interface PaidTotals {
  readonly prizes: readonly {mint: string; tokenProgram: string; claims: number; amount: string}[];
  readonly claims: number;
  readonly claimers: number;
}

/** A town or city name for a map cell, from OpenStreetMap; both null when none was found. */
export interface CellName {
  readonly city: string | null;
  readonly country: string | null;
}

export interface DropsStore {
  readonly kind: "memory" | "postgres";
  /** Whether a drop id was ever used (any status, forever). */
  dropIdTaken(id: string): Promise<boolean>;
  /** Inserts drops; false (and nothing written) if any id is already taken. */
  insertDrops(rows: readonly DropRow[]): Promise<boolean>;
  getDrop(id: string): Promise<DropRow | null>;
  /** Every row of a creation, in place then prize order. */
  dropsByGroup(groupId: string): Promise<DropRow[]>;
  /** Every drop, newest first (the team dashboard). */
  allDrops(): Promise<DropRow[]>;
  /** Active drops not yet expired. */
  liveDrops(now: number): Promise<DropRow[]>;
  setDropStatus(id: string, status: DropStatus, now: number): Promise<void>;
  /** The end as the chain now has it (after `end_early`). */
  setDropExpiry(id: string, expiresAt: number, now: number): Promise<void>;

  insertCodes(dropId: string, hashes: readonly string[], now: number): Promise<void>;
  countCodes(dropId: string): Promise<number>;
  /** null: no such code; else whether it has been used. */
  codeUsed(dropId: string, hash: string): Promise<boolean | null>;
  /** Marks the code used, once. False if missing or already used. */
  consumeCode(dropId: string, hash: string, claimId: string, now: number): Promise<boolean>;

  issueNonce(nonce: string, purpose: string, subject: string, expiresAt: number): Promise<void>;
  /** Spends a nonce once: true only if it exists for this purpose and subject and is unexpired. */
  consumeNonce(nonce: string, purpose: string, subject: string, now: number): Promise<boolean>;

  /** The wallet's row, created at `now` on first sight. */
  touchWallet(wallet: string, now: number): Promise<WalletRow>;
  setWalletFirstTx(wallet: string, firstTxAt: number): Promise<void>;

  addDevice(d: DeviceRow): Promise<void>;
  getDevice(id: string): Promise<DeviceRow | null>;
  touchDevice(id: string, counter: number, now: number): Promise<void>;

  logAttempt(a: AttemptRow): Promise<void>;
  attemptCounts(key: AttemptKey, since: number): Promise<{total: number; failed: number}>;
  /** Raw GPS and IP older than `before` reduced to inside/outside and a distance band. */
  reduceAttempts(before: number, now: number): Promise<number>;

  /** Stores a creation's conditions (once); an allowlist goes to `addEligible`. */
  setConditions(groupId: string, c: import("./conditions").PublicConditions, now: number): Promise<void>;
  getConditions(groupId: string): Promise<ConditionsRow | null>;
  setSnapshotTaken(groupId: string, at: number): Promise<void>;
  addEligible(groupId: string, list: EligibleList, wallets: readonly string[]): Promise<void>;
  isEligible(groupId: string, list: EligibleList, wallet: string): Promise<boolean>;
  /** Records an NFT drop's collection once; answers the stored one if another got there first. */
  setNft(n: NftRow): Promise<NftRow>;
  getNft(groupId: string): Promise<NftRow | null>;

  /** Claims (not rejected) by this wallet, device or X account, newest first. */
  personClaims(p: Person, since?: number): Promise<ClaimRow[]>;
  claimsForDrop(dropId: string): Promise<ClaimRow[]>;
  /** Claims that are queued, held or paid. */
  liveClaimCount(dropId: string): Promise<number>;
  /** False if it would break one-per-wallet, -device or -X-account on this drop. */
  insertClaim(c: ClaimRow): Promise<boolean>;
  getClaim(id: string): Promise<ClaimRow | null>;
  /** Moves a claim from one of `from` to `to`; false if it was not in `from`. */
  setClaimStatus(id: string, from: readonly ClaimStatus[], to: ClaimStatus, reason: string | null, now: number): Promise<boolean>;

  /** Keeps (or moves to this wallet) a browser's push subscription; at most a few per wallet. */
  savePushSub(s: PushSubRow): Promise<void>;
  deletePushSub(endpoint: string): Promise<void>;
  pushSubsFor(wallet: string): Promise<PushSubRow[]>;

  /* sleigh drops */
  /** The settings JSON the team saved on /admin/sleigh; null before the first save. */
  getSleighSettings(): Promise<string | null>;
  saveSleighSettings(json: string, now: number, by: string): Promise<void>;
  /** Sleigh pots (any status but abandoned) that end after `since`, earliest first. */
  sleighPots(since: number): Promise<DropRow[]>;
  /** Active spawns past their time become `expired` (freeing the pot's claim). How many. */
  expireSpawns(now: number): Promise<number>;
  /** False when the wallet or X account already has an active spawn. */
  insertSpawn(s: SpawnRow): Promise<boolean>;
  /** Records the spawn's passing X post; false if it already has one, or the post was used before. */
  setSpawnTweet(id: string, tweetId: string, tweetAt: number, now: number): Promise<boolean>;
  getSpawn(id: string): Promise<SpawnRow | null>;
  /** Active, unexpired spawns on a pot: each holds one of its claims. */
  activeSpawnCount(potDropId: string, now: number): Promise<number>;
  /** Spawns by this wallet or X account made at or after `since`, newest first. */
  spawnsOf(p: {wallet: string; xAccountId: string | null}, since: number): Promise<SpawnRow[]>;
  /** Every active, unexpired spawn (the team's live map). */
  activeSpawns(now: number): Promise<SpawnRow[]>;
  /** Moves a spawn from one of `from` to `to`; false if it was not in `from`. */
  setSpawnStatus(id: string, from: readonly SpawnStatus[], to: SpawnStatus, claimId: string | null, now: number): Promise<boolean>;
  /** Adds a reading to a spawn's trail (one per millisecond timestamp). */
  addTrailPoint(spawnId: string, p: TrailPoint): Promise<void>;
  /** The spawn's trail, oldest first. */
  trail(spawnId: string): Promise<TrailPoint[]>;

  /** Paid claims, most recently paid first, each with the drop row that paid it: the public feed. */
  recentPaid(limit: number): Promise<{claim: ClaimRow; drop: DropRow}[]>;
  /** Every paid claim added up: per prize (mint and token program), plus claims and distinct claimers. */
  paidTotals(): Promise<PaidTotals>;
  /** A map cell's cached place name (`stats.ts`); undefined when it was never looked up. */
  getCell(cell: string): Promise<CellName | undefined>;
  setCell(cell: string, name: CellName, now: number): Promise<void>;

  /** A team setting (`admin_settings`), e.g. the desk password's hash; null when unset. */
  getSetting(key: string): Promise<string | null>;
  setSetting(key: string, value: string, now: number, by: string): Promise<void>;
  /** Records a desk password attempt (`address`: the hashed IP); rows older than a day are dropped. */
  logDeskLogin(address: string, ok: boolean, now: number): Promise<void>;
  /** Wrong desk passwords since `since`, from one address, or from anywhere when null. */
  deskFailures(since: number, address: string | null): Promise<number>;
  /** Claims made since `since`, by status. */
  claimCounts(since: number): Promise<Record<ClaimStatus, number>>;

  /**
   * Runs `fn` with the given keys locked (advisory locks in Postgres, a mutex in memory), against a
   * store whose writes commit together or not at all.
   */
  transaction<T>(keys: readonly string[], fn: (tx: DropsStore) => Promise<T>): Promise<T>;
}

/* ===========================================================================
 * Memory
 * ======================================================================== */

export class MemoryDropsStore implements DropsStore {
  readonly kind = "memory" as const;
  readonly drops = new Map<string, DropRow>();
  readonly codes = new Map<string, {usedAt: number | null; claimId: string | null}>();
  readonly nonces = new Map<string, {purpose: string; subject: string; expiresAt: number}>();
  readonly wallets = new Map<string, WalletRow>();
  readonly devices = new Map<string, DeviceRow>();
  readonly attempts: AttemptRow[] = [];
  readonly claims = new Map<string, ClaimRow>();
  readonly pushSubs = new Map<string, PushSubRow>();
  readonly conditions = new Map<string, ConditionsRow>();
  readonly eligible = new Set<string>();
  readonly nfts = new Map<string, NftRow>();
  sleighSettings: string | null = null;
  readonly spawns = new Map<string, SpawnRow>();
  readonly trails = new Map<string, TrailPoint[]>();
  #lock: Promise<void> = Promise.resolve();
  #inTx = false;

  async dropIdTaken(id: string) {
    return this.drops.has(id);
  }
  async insertDrops(rows: readonly DropRow[]) {
    if (rows.some((r) => this.drops.has(r.id))) return false;
    for (const r of rows) this.drops.set(r.id, r);
    return true;
  }
  async getDrop(id: string) {
    return this.drops.get(id) ?? null;
  }
  async dropsByGroup(groupId: string) {
    return [...this.drops.values()].filter((d) => d.groupId === groupId).sort((a, b) => a.place - b.place || assetOf(a) - assetOf(b));
  }
  async setConditions(groupId: string, c: import("./conditions").PublicConditions, _now: number) {
    if (!this.conditions.has(groupId)) this.conditions.set(groupId, {groupId, conditions: c, snapshotAt: null});
  }
  async getConditions(groupId: string) {
    return this.conditions.get(groupId) ?? null;
  }
  async setSnapshotTaken(groupId: string, at: number) {
    const c = this.conditions.get(groupId);
    if (c) this.conditions.set(groupId, {...c, snapshotAt: at});
  }
  async addEligible(groupId: string, list: EligibleList, wallets: readonly string[]) {
    for (const w of wallets) this.eligible.add(`${groupId}|${list}|${w}`);
  }
  async isEligible(groupId: string, list: EligibleList, wallet: string) {
    return this.eligible.has(`${groupId}|${list}|${wallet}`);
  }
  async setNft(n: NftRow) {
    if (!this.nfts.has(n.groupId)) this.nfts.set(n.groupId, n);
    return this.nfts.get(n.groupId)!;
  }
  async getNft(groupId: string) {
    return this.nfts.get(groupId) ?? null;
  }
  async allDrops() {
    return [...this.drops.values()].sort((a, b) => b.createdAt - a.createdAt);
  }
  async liveDrops(now: number) {
    return [...this.drops.values()].filter((d) => d.status === "active" && d.expiresAt > now && !isSleighPot(d));
  }
  async setDropStatus(id: string, status: DropStatus, now: number) {
    const d = this.drops.get(id);
    if (d) this.drops.set(id, {...d, status, updatedAt: now});
  }
  async setDropExpiry(id: string, expiresAt: number, now: number) {
    const d = this.drops.get(id);
    if (d) this.drops.set(id, {...d, expiresAt, updatedAt: now});
  }

  async insertCodes(dropId: string, hashes: readonly string[], _now: number) {
    for (const h of hashes) if (!this.codes.has(`${dropId}:${h}`)) this.codes.set(`${dropId}:${h}`, {usedAt: null, claimId: null});
  }
  async countCodes(dropId: string) {
    return [...this.codes.keys()].filter((k) => k.startsWith(`${dropId}:`)).length;
  }
  async codeUsed(dropId: string, hash: string) {
    const c = this.codes.get(`${dropId}:${hash}`);
    return c === undefined ? null : c.usedAt !== null;
  }
  async consumeCode(dropId: string, hash: string, claimId: string, now: number) {
    const c = this.codes.get(`${dropId}:${hash}`);
    if (c === undefined || c.usedAt !== null) return false;
    this.codes.set(`${dropId}:${hash}`, {usedAt: now, claimId});
    return true;
  }

  async issueNonce(nonce: string, purpose: string, subject: string, expiresAt: number) {
    this.nonces.set(nonce, {purpose, subject, expiresAt});
  }
  async consumeNonce(nonce: string, purpose: string, subject: string, now: number) {
    const n = this.nonces.get(nonce);
    if (n === undefined || n.purpose !== purpose || n.subject !== subject) return false;
    this.nonces.delete(nonce);
    return n.expiresAt >= now;
  }

  async touchWallet(wallet: string, now: number) {
    const w = this.wallets.get(wallet) ?? {wallet, firstSeenAt: now, firstTxAt: null};
    this.wallets.set(wallet, w);
    return w;
  }
  async setWalletFirstTx(wallet: string, firstTxAt: number) {
    const w = this.wallets.get(wallet);
    if (w && (w.firstTxAt === null || firstTxAt < w.firstTxAt)) this.wallets.set(wallet, {...w, firstTxAt});
  }

  async addDevice(d: DeviceRow) {
    if (!this.devices.has(d.id)) this.devices.set(d.id, d);
  }
  async getDevice(id: string) {
    return this.devices.get(id) ?? null;
  }
  async touchDevice(id: string, counter: number, now: number) {
    const d = this.devices.get(id);
    if (d) this.devices.set(id, {...d, counter, lastUsedAt: now});
  }

  async logAttempt(a: AttemptRow) {
    this.attempts.push(a);
  }
  async attemptCounts(key: AttemptKey, since: number) {
    const rows = this.attempts.filter(
      (a) =>
        a.at >= since &&
        ((key.ipHash !== undefined && a.ipHash === key.ipHash) || (key.device !== undefined && a.device === key.device) || (key.wallet !== undefined && a.wallet === key.wallet)),
    );
    return {total: rows.length, failed: rows.filter((a) => a.failed).length};
  }
  async reduceAttempts(before: number, _now: number) {
    let n = 0;
    this.attempts.forEach((a, i) => {
      if (a.at < before && (a.ip !== null || a.gps !== null || a.ipHash !== null || a.ipLat !== null || a.distanceM !== null)) {
        this.attempts[i] = reduced(a);
        n++;
      }
    });
    return n;
  }

  async personClaims(p: Person, since = 0) {
    return [...this.claims.values()]
      .filter((c) => c.status !== "rejected" && c.createdAt >= since && (c.wallet === p.wallet || c.device === p.device || (p.xAccount != null && c.xAccount === p.xAccount)))
      .sort((a, b) => b.createdAt - a.createdAt);
  }
  async claimsForDrop(dropId: string) {
    return [...this.claims.values()].filter((c) => c.dropId === dropId).sort((a, b) => b.createdAt - a.createdAt);
  }
  async liveClaimCount(dropId: string) {
    return [...this.claims.values()].filter((c) => c.dropId === dropId && c.status !== "rejected").length;
  }
  async insertClaim(c: ClaimRow) {
    const clash = [...this.claims.values()].some(
      (o) => o.dropId === c.dropId && o.status !== "rejected" && (o.wallet === c.wallet || o.device === c.device || (c.xAccount != null && o.xAccount === c.xAccount)),
    );
    if (clash) return false;
    this.claims.set(c.id, c);
    return true;
  }
  async getClaim(id: string) {
    return this.claims.get(id) ?? null;
  }
  async setClaimStatus(id: string, from: readonly ClaimStatus[], to: ClaimStatus, reason: string | null, now: number) {
    const c = this.claims.get(id);
    if (!c || !from.includes(c.status)) return false;
    this.claims.set(id, {...c, status: to, reason, updatedAt: now});
    return true;
  }

  async savePushSub(s: PushSubRow) {
    this.pushSubs.set(s.endpoint, s);
    const mine = [...this.pushSubs.values()].filter((x) => x.wallet === s.wallet).sort((a, b) => b.createdAt - a.createdAt);
    for (const old of mine.slice(MAX_PUSH_SUBS_PER_WALLET)) this.pushSubs.delete(old.endpoint);
  }
  async deletePushSub(endpoint: string) {
    this.pushSubs.delete(endpoint);
  }
  async pushSubsFor(wallet: string) {
    return [...this.pushSubs.values()].filter((x) => x.wallet === wallet);
  }

  async getSleighSettings() {
    return this.sleighSettings;
  }
  async saveSleighSettings(json: string, _now: number, _by: string) {
    this.sleighSettings = json;
  }
  async sleighPots(since: number) {
    return [...this.drops.values()].filter((d) => isSleighPot(d) && d.status !== "abandoned" && d.expiresAt > since).sort((a, b) => a.opensAt - b.opensAt || a.createdAt - b.createdAt);
  }
  async expireSpawns(now: number) {
    let n = 0;
    for (const s of this.spawns.values()) {
      if (s.status === "active" && s.expiresAt <= now) {
        this.spawns.set(s.id, {...s, status: "expired", updatedAt: now});
        n++;
      }
    }
    return n;
  }
  async insertSpawn(s: SpawnRow) {
    const clash = [...this.spawns.values()].some((o) => o.status === "active" && (o.wallet === s.wallet || (s.xAccountId !== null && o.xAccountId === s.xAccountId)));
    if (clash || this.spawns.has(s.id)) return false;
    this.spawns.set(s.id, s);
    return true;
  }
  async getSpawn(id: string) {
    return this.spawns.get(id) ?? null;
  }
  async setSpawnTweet(id: string, tweetId: string, tweetAt: number, now: number) {
    const s = this.spawns.get(id);
    if (s === undefined || (s.tweetId ?? null) !== null || [...this.spawns.values()].some((o) => o.tweetId === tweetId)) return false;
    this.spawns.set(id, {...s, tweetId, tweetAt, updatedAt: now});
    return true;
  }
  async activeSpawnCount(potDropId: string, now: number) {
    return [...this.spawns.values()].filter((s) => s.potDropId === potDropId && s.status === "active" && s.expiresAt > now).length;
  }
  async spawnsOf(p: {wallet: string; xAccountId: string | null}, since: number) {
    return [...this.spawns.values()]
      .filter((s) => s.createdAt >= since && (s.wallet === p.wallet || (p.xAccountId !== null && s.xAccountId === p.xAccountId)))
      .sort((a, b) => b.createdAt - a.createdAt);
  }
  async activeSpawns(now: number) {
    return [...this.spawns.values()].filter((s) => s.status === "active" && s.expiresAt > now);
  }
  async setSpawnStatus(id: string, from: readonly SpawnStatus[], to: SpawnStatus, claimId: string | null, now: number) {
    const s = this.spawns.get(id);
    if (!s || !from.includes(s.status)) return false;
    this.spawns.set(id, {...s, status: to, claimId: claimId ?? s.claimId, updatedAt: now});
    return true;
  }
  async addTrailPoint(spawnId: string, p: TrailPoint) {
    const t = this.trails.get(spawnId) ?? [];
    if (!t.some((x) => x.at === p.at)) t.push(p);
    this.trails.set(spawnId, t);
  }
  async trail(spawnId: string) {
    return [...(this.trails.get(spawnId) ?? [])].sort((a, b) => a.at - b.at);
  }
  readonly cells = new Map<string, CellName>();
  async recentPaid(limit: number) {
    return [...this.claims.values()]
      .filter((c) => c.status === "paid")
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .flatMap((claim) => {
        const drop = this.drops.get(claim.dropId);
        return drop === undefined ? [] : [{claim, drop}];
      });
  }
  async paidTotals(): Promise<PaidTotals> {
    const by = new Map<string, {mint: string; tokenProgram: string; claims: number; amount: bigint}>();
    const wallets = new Set<string>();
    let claims = 0;
    for (const c of this.claims.values()) {
      if (c.status !== "paid") continue;
      const d = this.drops.get(c.dropId);
      if (d === undefined) continue;
      claims++;
      wallets.add(c.wallet);
      const k = `${d.mint}|${d.tokenProgram}`;
      const e = by.get(k) ?? {mint: d.mint, tokenProgram: d.tokenProgram, claims: 0, amount: 0n};
      e.claims++;
      e.amount += BigInt(d.amountPerClaim);
      by.set(k, e);
    }
    return {prizes: [...by.values()].map((e) => ({...e, amount: e.amount.toString()})), claims, claimers: wallets.size};
  }
  async getCell(cell: string) {
    return this.cells.get(cell);
  }
  async setCell(cell: string, name: CellName, _now: number) {
    this.cells.set(cell, name);
  }
  readonly settings = new Map<string, string>();
  readonly deskLogins: {address: string; ok: boolean; at: number}[] = [];
  async getSetting(key: string) {
    return this.settings.get(key) ?? null;
  }
  async setSetting(key: string, value: string, _now: number, _by: string) {
    this.settings.set(key, value);
  }
  async logDeskLogin(address: string, ok: boolean, now: number) {
    this.deskLogins.push({address, ok, at: now});
  }
  async deskFailures(since: number, address: string | null) {
    return this.deskLogins.filter((l) => !l.ok && l.at >= since && (address === null || l.address === address)).length;
  }
  async claimCounts(since: number) {
    const out: Record<ClaimStatus, number> = {queued: 0, held: 0, paid: 0, rejected: 0};
    for (const c of this.claims.values()) if (c.createdAt >= since) out[c.status]++;
    return out;
  }

  async transaction<T>(_keys: readonly string[], fn: (tx: DropsStore) => Promise<T>): Promise<T> {
    if (this.#inTx) return fn(this);
    const prev = this.#lock;
    let release!: () => void;
    this.#lock = new Promise((r) => (release = r));
    await prev;
    this.#inTx = true;
    // Snapshot what a failed transaction must not leave behind.
    const claims = new Map(this.claims);
    const codes = new Map(this.codes);
    const spawns = new Map(this.spawns);
    try {
      return await fn(this);
    } catch (e) {
      this.spawns.clear();
      for (const [k, v] of spawns) this.spawns.set(k, v);
      this.claims.clear();
      for (const [k, v] of claims) this.claims.set(k, v);
      this.codes.clear();
      for (const [k, v] of codes) this.codes.set(k, v);
      throw e;
    } finally {
      this.#inTx = false;
      release();
    }
  }
}

/** What an attempt keeps after 30 days: the outcome, inside/outside, and a distance band. */
function reduced(a: AttemptRow): AttemptRow {
  return {...a, ip: null, ipHash: null, gps: null, ipLat: null, ipLng: null, distanceM: null, distanceBand: a.distanceM === null ? (a.distanceBand ?? null) : distanceBand(a.distanceM)};
}

/* ===========================================================================
 * Postgres
 * ======================================================================== */

type Q = <T extends QueryResultRow>(text: string, params?: unknown[]) => Promise<T[]>;

const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));

function dropFrom(r: Record<string, unknown>): DropRow {
  return {
    id: r.id as string,
    groupId: r.group_id as string,
    place: Number(r.place),
    pubkey: r.pubkey as string,
    creator: r.creator as string,
    mint: r.mint as string,
    tokenProgram: r.token_program as string,
    tier: r.tier as string,
    type: r.type as DropType,
    codeKind: (r.code_kind as CodeKind | null) ?? null,
    title: r.title as string,
    lat: Number(r.lat),
    lng: Number(r.lng),
    radiusM: Number(r.radius_m),
    country: r.country as string,
    amountPerClaim: r.amount_per_claim as string,
    claimLimit: Number(r.claim_limit),
    opensAt: Number(r.opens_at),
    expiresAt: Number(r.expires_at),
    allowXMulti: r.allow_x_multi === true,
    rotatingSecret: (r.rotating_secret as string | null) ?? null,
    bufferPerClaim: r.buffer_per_claim as string,
    status: r.status as DropStatus,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    imageUrl: (r.image_url as string | null | undefined) ?? null,
    asset: Number(r.asset ?? 0),
  };
}

function claimFrom(r: Record<string, unknown>): ClaimRow {
  return {
    id: r.id as string,
    dropId: r.drop_id as string,
    groupId: r.group_id as string,
    wallet: r.wallet as string,
    xAccount: (r.x_account as string | null) ?? null,
    device: r.device as string,
    status: r.status as ClaimStatus,
    reason: (r.reason as string | null) ?? null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    paidSig: (r.paid_sig as string | null) ?? null,
    network: (r.network as string | null) ?? null,
    coarseLat: n(r.coarse_lat),
    coarseLng: n(r.coarse_lng),
    holdRequired: (r.hold_required as string | null | undefined) ?? null,
  };
}

const DROP_COLS =
  "id, group_id, place, pubkey, creator, mint, token_program, tier, type, code_kind, title, lat, lng, radius_m, country, amount_per_claim, claim_limit, opens_at, expires_at, allow_x_multi, rotating_secret, buffer_per_claim, status, created_at, updated_at, image_url, asset, chain";
const CLAIM_COLS = "id, drop_id, group_id, wallet, x_account, device, status, reason, created_at, updated_at, paid_sig, network, coarse_lat, coarse_lng, hold_required";

/** The queries, over either the pool or one transaction's client. */
class PgQueries {
  protected q: Q;
  constructor(q: Q | null) {
    this.q = q ?? (() => Promise.reject(new Error("no database")));
  }

  async dropIdTaken(id: string) {
    return (await this.q("SELECT 1 FROM drops WHERE id = $1", [id])).length > 0;
  }
  async insertDrops(rows: readonly DropRow[]) {
    for (const d of rows) {
      const r = await this.q(
        `INSERT INTO drops (${DROP_COLS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28) ON CONFLICT DO NOTHING RETURNING 1`,
        [d.id, d.groupId, d.place, d.pubkey, d.creator, d.mint, d.tokenProgram, d.tier, d.type, d.codeKind, d.title, d.lat, d.lng, d.radiusM, d.country, d.amountPerClaim, d.claimLimit, d.opensAt, d.expiresAt, d.allowXMulti === true, d.rotatingSecret, d.bufferPerClaim, d.status, d.createdAt, d.updatedAt, d.imageUrl ?? null, d.asset ?? 0, "solana"],
      );
      if (r.length !== 1) throw new DropIdTaken();
    }
    return true;
  }
  async getDrop(id: string) {
    const r = (await this.q<Record<string, unknown>>(`SELECT ${DROP_COLS} FROM drops WHERE id = $1`, [id]))[0];
    return r === undefined ? null : dropFrom(r);
  }
  async dropsByGroup(groupId: string) {
    return (await this.q<Record<string, unknown>>(`SELECT ${DROP_COLS} FROM drops WHERE group_id = $1 ORDER BY place, asset`, [groupId])).map(dropFrom);
  }
  async setConditions(groupId: string, c: import("./conditions").PublicConditions, now: number) {
    await this.q("INSERT INTO drop_conditions (group_id, conditions, snapshot_at, created_at) VALUES ($1, $2, NULL, $3) ON CONFLICT (group_id) DO NOTHING", [groupId, JSON.stringify(c), now]);
  }
  async getConditions(groupId: string) {
    const r = (await this.q<Record<string, unknown>>("SELECT group_id, conditions, snapshot_at FROM drop_conditions WHERE group_id = $1", [groupId]))[0];
    return r === undefined ? null : {groupId: String(r.group_id), conditions: JSON.parse(String(r.conditions)), snapshotAt: n(r.snapshot_at)};
  }
  async setSnapshotTaken(groupId: string, at: number) {
    await this.q("UPDATE drop_conditions SET snapshot_at = $2 WHERE group_id = $1", [groupId, at]);
  }
  async addEligible(groupId: string, list: EligibleList, wallets: readonly string[]) {
    for (let i = 0; i < wallets.length; i += 1_000) {
      const chunk = wallets.slice(i, i + 1_000);
      await this.q("INSERT INTO drop_eligible (group_id, list, wallet) SELECT $1, $2, unnest($3::text[]) ON CONFLICT DO NOTHING", [groupId, list, chunk]);
    }
  }
  async isEligible(groupId: string, list: EligibleList, wallet: string) {
    return (await this.q("SELECT 1 FROM drop_eligible WHERE group_id = $1 AND list = $2 AND wallet = $3", [groupId, list, wallet])).length === 1;
  }
  async setNft(x: NftRow) {
    await this.q(
      "INSERT INTO drop_nft (group_id, collection, collection_secret, name, image_uri, metadata_uri, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (group_id) DO NOTHING",
      [x.groupId, x.collection, x.collectionSecret, x.name, x.imageUri, x.metadataUri, x.createdAt],
    );
    return (await this.getNft(x.groupId))!;
  }
  async getNft(groupId: string) {
    const r = (await this.q<Record<string, unknown>>("SELECT group_id, collection, collection_secret, name, image_uri, metadata_uri, created_at FROM drop_nft WHERE group_id = $1", [groupId]))[0];
    return r === undefined
      ? null
      : {groupId: String(r.group_id), collection: String(r.collection), collectionSecret: String(r.collection_secret), name: String(r.name), imageUri: String(r.image_uri), metadataUri: String(r.metadata_uri), createdAt: Number(r.created_at)};
  }
  async allDrops() {
    return (await this.q<Record<string, unknown>>(`SELECT ${DROP_COLS} FROM drops ORDER BY created_at DESC LIMIT 1000`)).map(dropFrom);
  }
  async liveDrops(now: number) {
    return (await this.q<Record<string, unknown>>(`SELECT ${DROP_COLS} FROM drops WHERE status = 'active' AND expires_at > $1 AND type <> 'sleigh_pot' LIMIT 5000`, [now])).map(dropFrom);
  }
  async setDropStatus(id: string, status: DropStatus, now: number) {
    await this.q("UPDATE drops SET status = $2, updated_at = $3 WHERE id = $1", [id, status, now]);
  }
  async setDropExpiry(id: string, expiresAt: number, now: number) {
    await this.q("UPDATE drops SET expires_at = $2, updated_at = $3 WHERE id = $1", [id, expiresAt, now]);
  }
  async insertCodes(dropId: string, hashes: readonly string[], now: number) {
    if (hashes.length === 0) return;
    await this.q("INSERT INTO drop_codes (drop_id, code_hash, created_at) SELECT $1, h, $3 FROM unnest($2::text[]) AS h ON CONFLICT DO NOTHING", [dropId, hashes, now]);
  }
  async countCodes(dropId: string) {
    return Number((await this.q<{c: string}>("SELECT count(*) AS c FROM drop_codes WHERE drop_id = $1", [dropId]))[0]?.c ?? 0);
  }
  async codeUsed(dropId: string, hash: string) {
    const r = (await this.q<{used_at: string | null}>("SELECT used_at FROM drop_codes WHERE drop_id = $1 AND code_hash = $2", [dropId, hash]))[0];
    return r === undefined ? null : r.used_at !== null;
  }
  /** One statement: two claims racing for one code cannot both get it. */
  async consumeCode(dropId: string, hash: string, claimId: string, now: number) {
    const r = await this.q("UPDATE drop_codes SET used_at = $3, claim_id = $4 WHERE drop_id = $1 AND code_hash = $2 AND used_at IS NULL RETURNING 1", [dropId, hash, now, claimId]);
    return r.length === 1;
  }
  async issueNonce(nonce: string, purpose: string, subject: string, expiresAt: number) {
    await this.q("INSERT INTO drop_nonces (nonce, purpose, subject, expires_at) VALUES ($1,$2,$3,$4)", [nonce, purpose, subject, expiresAt]);
  }
  async consumeNonce(nonce: string, purpose: string, subject: string, now: number) {
    const r = await this.q("DELETE FROM drop_nonces WHERE nonce = $1 AND purpose = $2 AND subject = $3 AND expires_at >= $4 RETURNING 1", [nonce, purpose, subject, now]);
    await this.q("DELETE FROM drop_nonces WHERE expires_at < $1", [now]);
    return r.length === 1;
  }
  async touchWallet(wallet: string, now: number) {
    await this.q("INSERT INTO drop_wallets (wallet, first_seen_at) VALUES ($1, $2) ON CONFLICT (wallet) DO NOTHING", [wallet, now]);
    const r = (await this.q<Record<string, unknown>>("SELECT wallet, first_seen_at, first_tx_at FROM drop_wallets WHERE wallet = $1", [wallet]))[0]!;
    return {wallet, firstSeenAt: Number(r.first_seen_at), firstTxAt: n(r.first_tx_at)};
  }
  async setWalletFirstTx(wallet: string, firstTxAt: number) {
    await this.q("UPDATE drop_wallets SET first_tx_at = LEAST(COALESCE(first_tx_at, $2), $2) WHERE wallet = $1", [wallet, firstTxAt]);
  }
  async addDevice(d: DeviceRow) {
    await this.q("INSERT INTO drop_devices (id, public_key, counter, transports, created_at, last_used_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (id) DO NOTHING", [
      d.id,
      d.publicKey,
      d.counter,
      d.transports.join(","),
      d.createdAt,
      d.lastUsedAt,
    ]);
  }
  async getDevice(id: string) {
    const r = (await this.q<Record<string, unknown>>("SELECT * FROM drop_devices WHERE id = $1", [id]))[0];
    return r === undefined
      ? null
      : {id: r.id as string, publicKey: r.public_key as string, counter: Number(r.counter), transports: (r.transports as string).split(",").filter(Boolean), createdAt: Number(r.created_at), lastUsedAt: n(r.last_used_at)};
  }
  async touchDevice(id: string, counter: number, now: number) {
    await this.q("UPDATE drop_devices SET counter = $2, last_used_at = $3 WHERE id = $1", [id, counter, now]);
  }
  async logAttempt(a: AttemptRow) {
    await this.q(
      `INSERT INTO drop_attempts (at, drop_id, ip, ip_hash, device, wallet, ok, reason, failed, gps, ip_country, ip_lat, ip_lng, ip_asn, inside, distance_m, distance_band, claim_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [a.at, a.dropId, a.ip, a.ipHash, a.device, a.wallet, a.ok, a.reason, a.failed, a.gps, a.ipCountry, a.ipLat, a.ipLng, a.ipAsn, a.inside, a.distanceM, null, a.claimId],
    );
  }
  async attemptCounts(key: AttemptKey, since: number) {
    const where: string[] = [];
    const params: unknown[] = [since];
    if (key.ipHash !== undefined) where.push(`ip_hash = $${params.push(key.ipHash)}`);
    if (key.device !== undefined) where.push(`device = $${params.push(key.device)}`);
    if (key.wallet !== undefined) where.push(`wallet = $${params.push(key.wallet)}`);
    if (where.length === 0) return {total: 0, failed: 0};
    const r = (await this.q<{t: string; f: string}>(`SELECT count(*) AS t, count(*) FILTER (WHERE failed) AS f FROM drop_attempts WHERE at >= $1 AND (${where.join(" OR ")})`, params))[0];
    return {total: Number(r?.t ?? 0), failed: Number(r?.f ?? 0)};
  }
  async reduceAttempts(before: number, now: number) {
    const r = await this.q(
      `UPDATE drop_attempts SET
         distance_band = CASE
           WHEN distance_m IS NULL THEN distance_band
           WHEN distance_m <= 25 THEN '0-25m' WHEN distance_m <= 100 THEN '25-100m' WHEN distance_m <= 500 THEN '100-500m'
           WHEN distance_m <= 5000 THEN '500m-5km' WHEN distance_m <= 50000 THEN '5-50km' WHEN distance_m <= 500000 THEN '50-500km'
           ELSE '500km+' END,
         ip = NULL, ip_hash = NULL, gps = NULL, ip_lat = NULL, ip_lng = NULL, distance_m = NULL, reduced_at = $2
       WHERE at < $1 AND reduced_at IS NULL RETURNING 1`,
      [before, now],
    );
    return r.length;
  }
  async personClaims(p: Person, since = 0) {
    const rows = await this.q<Record<string, unknown>>(
      `SELECT ${CLAIM_COLS} FROM drop_claims WHERE status <> 'rejected' AND created_at >= $4 AND (wallet = $1 OR device = $2 OR ($3::text IS NOT NULL AND x_account = $3))
       ORDER BY created_at DESC LIMIT 1000`,
      [p.wallet, p.device, p.xAccount ?? null, since],
    );
    return rows.map(claimFrom);
  }
  async claimsForDrop(dropId: string) {
    return (await this.q<Record<string, unknown>>(`SELECT ${CLAIM_COLS} FROM drop_claims WHERE drop_id = $1 ORDER BY created_at DESC LIMIT 20000`, [dropId])).map(claimFrom);
  }
  async liveClaimCount(dropId: string) {
    return Number((await this.q<{c: string}>("SELECT count(*) AS c FROM drop_claims WHERE drop_id = $1 AND status <> 'rejected'", [dropId]))[0]?.c ?? 0);
  }
  async insertClaim(c: ClaimRow) {
    // The partial unique indexes make one live claim per wallet, per device and per X account a database rule.
    const r = await this.q(`INSERT INTO drop_claims (${CLAIM_COLS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT DO NOTHING RETURNING 1`, [
      c.id,
      c.dropId,
      c.groupId,
      c.wallet,
      c.xAccount ?? null,
      c.device,
      c.status,
      c.reason,
      c.createdAt,
      c.updatedAt,
      c.paidSig,
      c.network,
      c.coarseLat,
      c.coarseLng,
      c.holdRequired ?? null,
    ]);
    return r.length === 1;
  }
  async getClaim(id: string) {
    const r = (await this.q<Record<string, unknown>>(`SELECT ${CLAIM_COLS} FROM drop_claims WHERE id = $1`, [id]))[0];
    return r === undefined ? null : claimFrom(r);
  }
  async setClaimStatus(id: string, from: readonly ClaimStatus[], to: ClaimStatus, reason: string | null, now: number) {
    const r = await this.q("UPDATE drop_claims SET status = $3, reason = $4, updated_at = $5 WHERE id = $1 AND status = ANY($2) RETURNING 1", [id, from, to, reason, now]);
    return r.length === 1;
  }
  async getSleighSettings() {
    const r = (await this.q<{settings: string}>("SELECT settings FROM sleigh_settings WHERE id = 'sleigh'"))[0];
    return r === undefined ? null : String(r.settings);
  }
  async saveSleighSettings(json: string, now: number, by: string) {
    await this.q(
      "INSERT INTO sleigh_settings (id, settings, updated_at, updated_by) VALUES ('sleigh', $1, $2, $3) ON CONFLICT (id) DO UPDATE SET settings = $1, updated_at = $2, updated_by = $3",
      [json, now, by],
    );
  }
  async sleighPots(since: number) {
    return (
      await this.q<Record<string, unknown>>(`SELECT ${DROP_COLS} FROM drops WHERE type = 'sleigh_pot' AND status <> 'abandoned' AND expires_at > $1 ORDER BY opens_at, created_at LIMIT 400`, [since])
    ).map(dropFrom);
  }
  async expireSpawns(now: number) {
    return (await this.q("UPDATE sleigh_spawns SET status = 'expired', updated_at = $1 WHERE status = 'active' AND expires_at <= $1 RETURNING 1", [now])).length;
  }
  async setSpawnTweet(id: string, tweetId: string, tweetAt: number, now: number) {
    // The unique index on tweet_id refuses a post already used for another sleigh drop.
    const r = await this.q("UPDATE sleigh_spawns SET tweet_id = $2, tweet_at = $3, updated_at = $4 WHERE id = $1 AND tweet_id IS NULL AND NOT EXISTS (SELECT 1 FROM sleigh_spawns WHERE tweet_id = $2) RETURNING 1", [id, tweetId, tweetAt, now]).catch(() => []);
    return r.length === 1;
  }
  async insertSpawn(s: SpawnRow) {
    // The partial unique indexes make one active spawn per wallet and per X account a database rule.
    const r = await this.q(`INSERT INTO sleigh_spawns (${SPAWN_COLS}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ON CONFLICT DO NOTHING RETURNING 1`, [
      s.id,
      s.wallet,
      s.xAccountId,
      s.potDropId,
      s.lat,
      s.lng,
      s.radiusM,
      s.country,
      s.originLat,
      s.originLng,
      s.createdAt,
      s.expiresAt,
      s.status,
      s.claimId,
      s.updatedAt,
    ]);
    return r.length === 1;
  }
  async getSpawn(id: string) {
    const r = (await this.q<Record<string, unknown>>(`SELECT ${SPAWN_COLS}, tweet_id, tweet_at FROM sleigh_spawns WHERE id = $1`, [id]))[0];
    return r === undefined ? null : spawnFrom(r);
  }
  async activeSpawnCount(potDropId: string, now: number) {
    return Number((await this.q<{c: string}>("SELECT count(*) AS c FROM sleigh_spawns WHERE pot_drop_id = $1 AND status = 'active' AND expires_at > $2", [potDropId, now]))[0]?.c ?? 0);
  }
  async spawnsOf(p: {wallet: string; xAccountId: string | null}, since: number) {
    return (
      await this.q<Record<string, unknown>>(
        `SELECT ${SPAWN_COLS}, tweet_id, tweet_at FROM sleigh_spawns WHERE created_at >= $3 AND (wallet = $1 OR ($2::text IS NOT NULL AND x_account_id = $2)) ORDER BY created_at DESC LIMIT 200`,
        [p.wallet, p.xAccountId, since],
      )
    ).map(spawnFrom);
  }
  async activeSpawns(now: number) {
    return (await this.q<Record<string, unknown>>(`SELECT ${SPAWN_COLS}, tweet_id, tweet_at FROM sleigh_spawns WHERE status = 'active' AND expires_at > $1 LIMIT 5000`, [now])).map(spawnFrom);
  }
  async setSpawnStatus(id: string, from: readonly SpawnStatus[], to: SpawnStatus, claimId: string | null, now: number) {
    const r = await this.q("UPDATE sleigh_spawns SET status = $3, claim_id = COALESCE($4, claim_id), updated_at = $5 WHERE id = $1 AND status = ANY($2) RETURNING 1", [id, from, to, claimId, now]);
    return r.length === 1;
  }
  async addTrailPoint(spawnId: string, p: TrailPoint) {
    await this.q("INSERT INTO sleigh_trail (spawn_id, at, lat, lng, accuracy) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING", [spawnId, p.at, p.lat, p.lng, p.accuracy]);
  }
  async trail(spawnId: string) {
    const rows = await this.q<Record<string, unknown>>("SELECT at, lat, lng, accuracy FROM sleigh_trail WHERE spawn_id = $1 ORDER BY at LIMIT 1000", [spawnId]);
    return rows.map((r) => ({at: Number(r.at), lat: Number(r.lat), lng: Number(r.lng), accuracy: Number(r.accuracy)}));
  }
  async recentPaid(limit: number) {
    const claims = (await this.q<Record<string, unknown>>(`SELECT ${CLAIM_COLS} FROM drop_claims WHERE status = 'paid' ORDER BY updated_at DESC LIMIT $1`, [limit])).map(claimFrom);
    const ids = [...new Set(claims.map((c) => c.dropId))];
    const drops = ids.length === 0 ? [] : (await this.q<Record<string, unknown>>(`SELECT ${DROP_COLS} FROM drops WHERE id = ANY($1)`, [ids])).map(dropFrom);
    const byId = new Map(drops.map((d) => [d.id, d]));
    return claims.flatMap((claim) => {
      const drop = byId.get(claim.dropId);
      return drop === undefined ? [] : [{claim, drop}];
    });
  }
  async paidTotals(): Promise<PaidTotals> {
    const prizes = await this.q<{mint: string; token_program: string; claims: string; amount: string}>(
      "SELECT d.mint, d.token_program, count(*) AS claims, sum(d.amount_per_claim::numeric)::text AS amount FROM drop_claims c JOIN drops d ON d.id = c.drop_id WHERE c.status = 'paid' GROUP BY d.mint, d.token_program",
    );
    const t = (await this.q<{claims: string; claimers: string}>("SELECT count(*) AS claims, count(DISTINCT wallet) AS claimers FROM drop_claims WHERE status = 'paid'"))[0];
    return {
      prizes: prizes.map((r) => ({mint: r.mint, tokenProgram: r.token_program, claims: Number(r.claims), amount: r.amount.split(".")[0] ?? "0"})),
      claims: Number(t?.claims ?? 0),
      claimers: Number(t?.claimers ?? 0),
    };
  }
  async getCell(cell: string) {
    const r = (await this.q<{city: string | null; country: string | null}>("SELECT city, country FROM place_cells WHERE cell = $1", [cell]))[0];
    return r === undefined ? undefined : {city: r.city, country: r.country};
  }
  async setCell(cell: string, name: CellName, now: number) {
    await this.q("INSERT INTO place_cells (cell, city, country, fetched_at) VALUES ($1, $2, $3, $4) ON CONFLICT (cell) DO UPDATE SET city = $2, country = $3, fetched_at = $4", [cell, name.city, name.country, now]);
  }
  async getSetting(key: string) {
    return (await this.q<{value: string}>("SELECT value FROM admin_settings WHERE key = $1", [key]))[0]?.value ?? null;
  }
  async setSetting(key: string, value: string, now: number, by: string) {
    await this.q("INSERT INTO admin_settings (key, value, updated_at, updated_by) VALUES ($1, $2, $3, $4) ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = $3, updated_by = $4", [key, value, now, by]);
  }
  async logDeskLogin(address: string, ok: boolean, now: number) {
    await this.q("INSERT INTO desk_logins (at, address, ok) VALUES ($1, $2, $3)", [now, address, ok]);
    await this.q("DELETE FROM desk_logins WHERE at < $1", [now - 86_400]);
  }
  async deskFailures(since: number, address: string | null) {
    const r = await this.q<{c: string}>("SELECT count(*) AS c FROM desk_logins WHERE NOT ok AND at >= $1 AND ($2::text IS NULL OR address = $2)", [since, address]);
    return Number(r[0]?.c ?? 0);
  }
  async claimCounts(since: number) {
    const out: Record<ClaimStatus, number> = {queued: 0, held: 0, paid: 0, rejected: 0};
    for (const r of await this.q<{status: ClaimStatus; c: string}>("SELECT status, count(*) AS c FROM drop_claims WHERE created_at >= $1 GROUP BY status", [since])) out[r.status] = Number(r.c);
    return out;
  }
  async savePushSub(s: PushSubRow) {
    await this.q(
      "INSERT INTO drop_push_subs (endpoint, wallet, p256dh, auth, created_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (endpoint) DO UPDATE SET wallet = $2, p256dh = $3, auth = $4, created_at = $5",
      [s.endpoint, s.wallet, s.p256dh, s.auth, s.createdAt],
    );
    await this.q(
      `DELETE FROM drop_push_subs WHERE wallet = $1 AND endpoint NOT IN (SELECT endpoint FROM drop_push_subs WHERE wallet = $1 ORDER BY created_at DESC LIMIT ${MAX_PUSH_SUBS_PER_WALLET})`,
      [s.wallet],
    );
  }
  async deletePushSub(endpoint: string) {
    await this.q("DELETE FROM drop_push_subs WHERE endpoint = $1", [endpoint]);
  }
  async pushSubsFor(wallet: string) {
    const rows = await this.q<Record<string, unknown>>("SELECT endpoint, wallet, p256dh, auth, created_at FROM drop_push_subs WHERE wallet = $1", [wallet]);
    return rows.map((r) => ({endpoint: String(r.endpoint), wallet: String(r.wallet), p256dh: String(r.p256dh), auth: String(r.auth), createdAt: Number(r.created_at)}));
  }
}

class DropIdTaken extends Error {}

function spawnFrom(r: Record<string, unknown>): SpawnRow {
  return {
    id: String(r.id),
    wallet: String(r.wallet),
    xAccountId: (r.x_account_id as string | null) ?? null,
    potDropId: String(r.pot_drop_id),
    lat: Number(r.lat),
    lng: Number(r.lng),
    radiusM: Number(r.radius_m),
    country: (r.country as string | null) ?? null,
    originLat: Number(r.origin_lat),
    originLng: Number(r.origin_lng),
    createdAt: Number(r.created_at),
    expiresAt: Number(r.expires_at),
    status: r.status as SpawnStatus,
    claimId: (r.claim_id as string | null) ?? null,
    updatedAt: Number(r.updated_at),
    tweetId: (r.tweet_id as string | null | undefined) ?? null,
    tweetAt: r.tweet_at === null || r.tweet_at === undefined ? null : Number(r.tweet_at),
  };
}

const SPAWN_COLS = "id, wallet, x_account_id, pot_drop_id, lat, lng, radius_m, country, origin_lat, origin_lng, created_at, expires_at, status, claim_id, updated_at";

class PgTxStore extends PgQueries implements DropsStore {
  readonly kind = "postgres" as const;
  async transaction<T>(_keys: readonly string[], fn: (tx: DropsStore) => Promise<T>): Promise<T> {
    return fn(this);
  }
}

/** How long one query may take, including checking out a connection. */
const QUERY_MS = 6_000;
const CONNECT_MS = 15_000;

export class PostgresDropsStore extends PgQueries implements DropsStore {
  readonly kind = "postgres" as const;
  #pool: Pool | null = null;
  #ready: Promise<void> | null = null;

  constructor(readonly url: string) {
    super(null);
    this.q = ((text: string, params?: unknown[]) => this.#run(text, params)) as Q;
  }

  /** Lazily connected; the schema is created on first use. */
  async #db(): Promise<Pool> {
    if (this.#pool === null) {
      this.#pool = new Pool({connectionString: this.url, max: 5, connectionTimeoutMillis: CONNECT_MS, query_timeout: QUERY_MS, idleTimeoutMillis: 10 * 60_000, keepAlive: true});
      this.#pool.on("error", () => undefined);
    }
    const pool = this.#pool;
    if (this.#ready === null) {
      const attempt = (async () => {
        for (const s of DROPS_SCHEMA) await pool.query(s);
      })();
      this.#ready = attempt;
      attempt.catch(() => {
        if (this.#ready === attempt) this.#ready = null;
      });
    }
    await this.#ready;
    return pool;
  }

  async #run<T extends QueryResultRow>(text: string, params: unknown[] = []): Promise<T[]> {
    const pool = await this.#db();
    return (await pool.query<T>(text, params)).rows;
  }

  /** All of a creation's rows or none. */
  override async insertDrops(rows: readonly DropRow[]) {
    try {
      return await this.transaction([], (tx) => tx.insertDrops(rows));
    } catch (e) {
      if (e instanceof DropIdTaken) return false;
      throw e;
    }
  }

  async transaction<T>(keys: readonly string[], fn: (tx: DropsStore) => Promise<T>): Promise<T> {
    const pool = await this.#db();
    const client: PoolClient = await pool.connect();
    try {
      await client.query("BEGIN");
      // Sorted, so two transactions over the same people always lock in the same order.
      for (const k of [...new Set(keys)].sort()) await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [k]);
      const tx = new PgTxStore(async <R extends QueryResultRow>(text: string, params: unknown[] = []) => (await client.query<R>(text, params)).rows);
      const out = await fn(tx);
      await client.query("COMMIT");
      return out;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }
}

/* ===========================================================================
 * Selection
 * ======================================================================== */

const g = globalThis as unknown as {__xmasDropsStore?: DropsStore | null};

export function getDropsStore(env: Readonly<Record<string, string | undefined>> = process.env): DropsStore | null {
  if (g.__xmasDropsStore !== undefined) return g.__xmasDropsStore;
  const url = env.DATABASE_URL?.trim();
  if (url) g.__xmasDropsStore = new PostgresDropsStore(url);
  else if (env.NODE_ENV !== "production") g.__xmasDropsStore = new MemoryDropsStore();
  else g.__xmasDropsStore = null;
  return g.__xmasDropsStore;
}

export function setDropsStoreForTests(store: DropsStore | null | undefined): void {
  if (store === undefined) delete g.__xmasDropsStore;
  else g.__xmasDropsStore = store;
}
