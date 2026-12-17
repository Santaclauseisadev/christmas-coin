import {randomUUID} from "node:crypto";
import {hostname} from "node:os";
import {isNftDrop} from "./program.js";
import {isReleased, reviewClaims, REVIEW_LOOKBACK_SECS} from "./review.js";
import type {DropsStore, DueClaim} from "./store.js";

/**
 * The payout run (every minute) and the daily privacy reduction.
 *
 * A payout run, under a database lock so two worker instances never work the queue at once:
 *
 *   1. take queued claims older than the settlement delay (XMAS_DROPS_SETTLE_MINUTES, default 2),
 *      or on a place that expires within RUSH_SECS (so the last claims are paid before it closes),
 *      in batches, oldest first;
 *   2. claims on a place paused in the database or on chain wait; claims on a place that expired
 *      on chain or paid its last claim are rejected (the program would refuse them forever);
 *      claims whose place's account is gone are held (a person looks);
 *   3. a claim whose `ClaimRecord` already exists was paid: it is recorded as paid with that
 *      payout's signature (the database was behind; the chain pays a wallet once and is the truth);
 *   4. the review (`review.ts`) holds what it flags;
 *   5. on a holder-only drop, a wallet that no longer holds enough of the token is held (unless the
 *      team released it), and one whose balance can't be read waits;
 *   6. the rest are paid with `payout` / `payout_sol` / `payout_nft`, the relayer signing and paying
 *      the fee (an NFT drop without its metadata row is held).
 *      Success: paid, with the signature. A definitive refusal (expired, limit reached): rejected
 *      with the program's error. Already claimed: paid, as in 3. Paused: waits. Anything else is
 *      retried on the next run, and held after MAX_RETRIES failed runs.
 *
 * The worker never rejects a claim on suspicion; it only rejects what the program itself refuses.
 * It stops with an error (an alarm) when the relayer is not the program's payout authority or is
 * running out of SOL, and pays nothing while the program is paused.
 */

/** A place on chain, as the worker needs it. */
export interface ChainDrop {
  readonly claimLimit: number;
  readonly claimed: number;
  readonly opensAt: number;
  readonly expiresAt: number;
  readonly paused: boolean;
}

/** What the worker needs from Solana; `chain.ts` is the real one, the tests use a fake. */
export interface DropsChain {
  /** The relayer's address (base58). */
  readonly relayer: string;
  /** The cluster's time (falls back to the clock). */
  now(): Promise<number>;
  config(): Promise<{payoutAuthority: string; paused: boolean} | null>;
  /** The relayer's SOL balance, in lamports. */
  relayerBalance(): Promise<number>;
  /** Place pubkey -> its account, or null when there is none. */
  drops(pubkeys: readonly string[]): Promise<Map<string, ChainDrop | null>>;
  /** Of these (place, wallet) pairs, the ones with a `ClaimRecord`, as `${drop}:${wallet}`. */
  claimRecords(pairs: readonly {drop: string; wallet: string}[]): Promise<Set<string>>;
  /** The signature that created this pair's `ClaimRecord`, if it can be found. */
  paidSignature(drop: string, wallet: string): Promise<string | null>;
  /**
   * Sends `payout` (`payout_sol` for a SOL drop, `payout_nft` with `nft` for an NFT drop) and waits
   * for confirmation; the signature, or throws.
   */
  pay(drop: {pubkey: string; mint: string; tokenProgram: string}, wallet: string, nft?: {name: string; uri: string}): Promise<string>;
  /** Who sent `wallet` its first SOL (null: none, or the wallet is too old and busy to matter). */
  firstFunder(wallet: string): Promise<string | null>;
  /** Whether `funder` is a service (1,000+ transactions). */
  isBusy(funder: string): Promise<boolean>;
  /** A wallet's current raw balance of a token, for holder-only drops; null when it can't be read. */
  holding(wallet: string, mint: string): Promise<bigint | null>;
}

export interface PayoutDeps {
  readonly store: DropsStore;
  readonly chain: DropsChain;
  /** Wall-clock unix seconds (claims are timed by the site's clock). */
  readonly clock?: () => number;
  readonly settleSecs?: number;
  readonly batchSize?: number;
  readonly maxRetries?: number;
  /** Stop starting new payouts after this long. */
  readonly budgetMs?: number;
  /** Funding-wallet lookups (RPC) per run; the rest wait for the next run. */
  readonly lookupsPerRun?: number;
  /** Asked before each payout: true ends the run early (shutdown). */
  readonly shouldStop?: () => boolean;
  readonly log?: (msg: string, fields?: Record<string, unknown>) => void;
}

export const DEFAULT_SETTLE_SECS = 2 * 60;
/** A place expiring within this long has its queued claims paid without waiting out the delay. */
export const RUSH_SECS = 30 * 60;
export const BATCH_SIZE = 50;
export const MAX_RETRIES = 5;
export const BUDGET_MS = 8 * 60_000;
export const LOOKUPS_PER_RUN = 300;
/** The lock outlives a run that overruns its budget. */
export const LOCK_SECS = 20 * 60;
export const LOCK_NAME = "drops.payout";
/** Below this the relayer cannot be trusted to front rent for a token account and a claim record. */
export const MIN_RELAYER_LAMPORTS = 10_000_000;

/** `xmas_drops` errors (IDL `errors`), by code. */
const PROGRAM_ERRORS: Readonly<Record<number, string>> = {
  6000: "Paused",
  6001: "DropPaused",
  6002: "NotOpen",
  6003: "Expired",
  6004: "LimitReached",
  6008: "NotPayoutAuthority",
  6016: "WrongAccount",
};

export type PayoutFailure =
  /** The `ClaimRecord` exists: this wallet was already paid by this place. */
  | {readonly kind: "claimed"}
  /** The program will refuse this claim forever: reject it. */
  | {readonly kind: "refused"; readonly reason: string}
  /** Paused (the program or the place): the claim waits, no retry counted. */
  | {readonly kind: "paused"; readonly reason: string}
  /** The worker's own setup is wrong (the relayer is not the payout authority): stop the run. */
  | {readonly kind: "fatal"; readonly reason: string}
  /** Anything else: retry on the next run. */
  | {readonly kind: "transient"; readonly reason: string};

/** Error text plus any simulation logs, without anything that could be a key. */
function errorText(e: unknown): string {
  const parts: string[] = [];
  if (e instanceof Error) parts.push(e.message);
  else if (typeof e === "object" && e !== null && "message" in e) parts.push(String((e as {message: unknown}).message));
  else parts.push(String(e));
  const logs = (e as {logs?: unknown; transactionLogs?: unknown} | null)?.logs ?? (e as {transactionLogs?: unknown} | null)?.transactionLogs;
  if (Array.isArray(logs)) parts.push(...logs.map(String));
  return parts.join("\n");
}

/** Sorts a failed payout into what the worker does next. */
export function classifyPayoutError(e: unknown): PayoutFailure {
  const text = errorText(e);
  // `init` on an existing ClaimRecord: the System Program's "already in use".
  if (/already in use/i.test(text)) return {kind: "claimed"};
  let code: number | null = null;
  const hex = /custom program error: 0x([0-9a-f]+)/i.exec(text);
  if (hex) code = parseInt(hex[1]!, 16);
  const anchor = /Error Number: (\d+)/.exec(text);
  if (code === null && anchor) code = Number(anchor[1]);
  const custom = /"Custom":\s*(\d+)/.exec(text);
  if (code === null && custom) code = Number(custom[1]);
  const name = code === null ? null : (PROGRAM_ERRORS[code] ?? null);
  switch (name) {
    case "Expired":
    case "LimitReached":
      return {kind: "refused", reason: `chain: ${name}`};
    case "Paused":
    case "DropPaused":
      return {kind: "paused", reason: `chain: ${name}`};
    case "NotPayoutAuthority":
      return {kind: "fatal", reason: "the relayer key is not the program's payout authority"};
    case "NotOpen":
      return {kind: "transient", reason: "chain: NotOpen"};
    default:
      return {kind: "transient", reason: (code !== null ? `chain error ${code}: ` : "") + text.split("\n")[0]!.slice(0, 200)};
  }
}

/** A setup problem a person must fix (wrong key, empty relayer): the loop raises it as an alarm. */
export class PayoutAlarm extends Error {
  override readonly name = "PayoutAlarm";
}

export interface PayoutReport {
  paid: number;
  alreadyPaid: number;
  held: number;
  rejected: number;
  waiting: number;
  retried: number;
}

const summary = (r: PayoutReport) =>
  `paid ${r.paid}, already paid ${r.alreadyPaid}, held ${r.held}, rejected ${r.rejected}, waiting ${r.waiting}, retry later ${r.retried}`;

class StopRun extends Error {}

export async function runPayout(deps: PayoutDeps): Promise<string> {
  const {store, chain} = deps;
  const clock = deps.clock ?? (() => Math.floor(Date.now() / 1000));
  const settle = deps.settleSecs ?? DEFAULT_SETTLE_SECS;
  const batchSize = deps.batchSize ?? BATCH_SIZE;
  const maxRetries = deps.maxRetries ?? MAX_RETRIES;
  const budgetMs = deps.budgetMs ?? BUDGET_MS;
  const shouldStop = deps.shouldStop ?? (() => false);
  let lookups = deps.lookupsPerRun ?? LOOKUPS_PER_RUN;
  const log = deps.log ?? (() => undefined);
  const started = Date.now();
  const outOfTime = () => Date.now() - started >= budgetMs || shouldStop();

  if (!(await store.tablesExist())) return "no drops tables yet (the web app creates them on first use)";

  const owner = `${hostname()}:${process.pid}:${randomUUID()}`;
  if (!(await store.lock(LOCK_NAME, owner, clock(), clock() + LOCK_SECS))) return "another instance is paying; skipped";

  const report: PayoutReport = {paid: 0, alreadyPaid: 0, held: 0, rejected: 0, waiting: 0, retried: 0};
  try {
    // Runs every minute: with nothing due, stop before asking Solana anything.
    if ((await store.dueClaims(clock() - settle, clock() + RUSH_SECS, 1, [])).length === 0) return "nothing due";
    const config = await chain.config();
    if (config === null) throw new PayoutAlarm("the xmas_drops config account was not found: is XMAS_DROPS_PROGRAM_ID right, and is the program initialised?");
    if (config.payoutAuthority !== chain.relayer) throw new PayoutAlarm("XMAS_DROPS_RELAYER_KEY is not the program's payout authority");
    if (config.paused) return "the drops program is paused: nothing paid";
    const balance = await chain.relayerBalance();
    if (balance < MIN_RELAYER_LAMPORTS) throw new PayoutAlarm(`the relayer holds ${balance / 1e9} SOL; top it up (at least ${MIN_RELAYER_LAMPORTS / 1e9} SOL)`);

    // Claims left queued this run (paused, waiting on a lookup, failed): not selected again.
    const skip = new Set<string>();
    const wait = (id: string) => {
      skip.add(id);
      report.waiting++;
    };
    const retryOrHold = async (c: DueClaim, reason: string) => {
      skip.add(c.id);
      const n = await store.bumpRetries(c.id, reason, clock());
      if (n >= maxRetries) {
        if (await store.hold(c.id, `payout failed ${n} times: ${reason}`.slice(0, 300), clock())) report.held++;
      } else report.retried++;
    };
    const recordPaid = async (c: DueClaim) => {
      const sig = await chain.paidSignature(c.drop.pubkey, c.wallet).catch(() => null);
      if (await store.markPaid(c.id, sig, "already paid on chain", clock())) report.alreadyPaid++;
    };
    const relock = async () => {
      if (!(await store.lock(LOCK_NAME, owner, clock(), clock() + LOCK_SECS))) throw new StopRun("lost the payout lock");
    };

    while (!outOfTime()) {
      const due = await store.dueClaims(clock() - settle, clock() + RUSH_SECS, batchSize, [...skip]);
      if (due.length === 0) break;
      await relock();

      const chainNow = await chain.now();
      /** Paid in this batch, per place, on top of the on-chain count read just below. */
      const paidNow = new Map<string, number>();
      const onChain = await chain.drops([...new Set(due.map((c) => c.drop.pubkey))]);

      // The place's state first: paused, gone, expired.
      const live: DueClaim[] = [];
      for (const c of due) {
        const d = onChain.get(c.drop.pubkey) ?? null;
        if (c.drop.status !== "active") wait(c.id);
        else if (d === null) {
          if (await store.hold(c.id, "the drop's account was not found on chain", clock())) report.held++;
          skip.add(c.id);
        } else if (d.paused) wait(c.id);
        else if (chainNow > d.expiresAt) {
          if (await store.reject(c.id, "the drop expired before payout", clock())) report.rejected++;
        } else live.push(c);
      }

      // Already paid on chain (the database was behind): record it, never pay again.
      const records = live.length === 0 ? new Set<string>() : await chain.claimRecords(live.map((c) => ({drop: c.drop.pubkey, wallet: c.wallet})));
      const unpaid: DueClaim[] = [];
      for (const c of live) {
        if (records.has(`${c.drop.pubkey}:${c.wallet}`)) await recordPaid(c);
        else unpaid.push(c);
      }
      if (unpaid.length === 0) continue;

      // The review: load the clusters around the batch, and the funding wallets they need.
      const times = unpaid.map((c) => c.createdAt);
      const context = await store.groupClaims(
        [...new Set(unpaid.map((c) => c.groupId))],
        Math.min(...times) - REVIEW_LOOKBACK_SECS,
        Math.max(...times) + REVIEW_LOOKBACK_SECS,
      );
      const toReview = unpaid.filter((c) => !isReleased(c.reason));
      const wallets = [...new Set([...toReview.map((c) => c.wallet), ...context.map((c) => c.wallet)])];
      const funders = await store.funders(wallets);
      const pending = new Set<string>();
      const failed = new Map<string, string>();
      for (const w of wallets) {
        if (funders.has(w)) continue;
        if (lookups <= 0) {
          pending.add(w);
          continue;
        }
        lookups--;
        try {
          const f = await chain.firstFunder(w);
          funders.set(w, f);
          await store.saveFunder(w, f, clock());
        } catch (e) {
          pending.add(w);
          failed.set(w, `funding lookup failed: ${String(e instanceof Error ? e.message : e).slice(0, 120)}`);
        }
      }
      const funderSet = [...new Set([...funders.values()].filter((f): f is string => f !== null))];
      const busyKnown = await store.busyFunders(funderSet);
      const busy = new Set<string>();
      for (const f of funderSet) {
        let b = busyKnown.get(f);
        if (b === undefined) {
          if (lookups <= 0) continue;
          lookups--;
          try {
            b = await chain.isBusy(f);
            await store.saveFunderActivity(f, b, clock());
          } catch {
            // Unknown: treated as not busy, which can only hold a claim wrongly, never pay one.
            continue;
          }
        }
        if (b) busy.add(f);
      }

      const held = reviewClaims({candidates: toReview, context, funders, busy});
      const pay: DueClaim[] = [];
      for (const c of unpaid) {
        const why = held.get(c.id);
        if (why !== undefined) {
          if (await store.hold(c.id, why, clock())) report.held++;
          skip.add(c.id);
        } else if (!isReleased(c.reason) && pending.has(c.wallet)) {
          // Its own funding wallet is not known yet: it waits (and counts as a failure if the lookup did).
          const err = failed.get(c.wallet);
          if (err !== undefined) await retryOrHold(c, err);
          else wait(c.id);
        } else pay.push(c);
      }

      // Pay, one transaction per claim, until the budget runs out.
      // Holder-only drops: the wallet must still hold enough of the token at payout time, unless the
      // team released the claim. A wallet that sold between claiming and payout is held for review.
      const conditionOf = new Map<string, {mint: string; minimum: bigint} | null>();
      const stillHolds: DueClaim[] = [];
      for (const c of pay) {
        if (!conditionOf.has(c.groupId)) conditionOf.set(c.groupId, await store.holdCondition(c.groupId));
        const cond = conditionOf.get(c.groupId)!;
        if (cond === null || isReleased(c.reason)) {
          stillHolds.push(c);
          continue;
        }
        const bal = await chain.holding(c.wallet, cond.mint).catch(() => null);
        if (bal === null) wait(c.id);
        // The amount the claim needed when made ($20 worth then), else the drop's stored minimum.
        else if (bal < (c.holdRequired !== null && /^\d{1,30}$/.test(c.holdRequired) ? BigInt(c.holdRequired) : cond.minimum)) {
          if (await store.hold(c.id, "review: the wallet no longer holds the token this drop is for", clock())) report.held++;
          skip.add(c.id);
        } else stillHolds.push(c);
      }

      for (const c of stillHolds) {
        if (outOfTime()) {
          wait(c.id);
          continue;
        }
        const d = onChain.get(c.drop.pubkey)!;
        const done = paidNow.get(c.drop.pubkey) ?? 0;
        if (d.claimed + done >= d.claimLimit) {
          if (await store.reject(c.id, "the drop has paid its last claim", clock())) report.rejected++;
          continue;
        }
        await relock();
        try {
          let nft: {name: string; uri: string} | undefined;
          if (isNftDrop(c.drop.tokenProgram)) {
            nft = (await store.nftOf(c.groupId)) ?? undefined;
            // Without its name and metadata the NFT can't be minted: hold it for a person to look at.
            if (nft === undefined) {
              if (await store.hold(c.id, "the NFT drop's metadata was not found", clock())) report.held++;
              continue;
            }
          }
          const sig = await chain.pay(c.drop, c.wallet, nft);
          paidNow.set(c.drop.pubkey, done + 1);
          if (await store.markPaid(c.id, sig, null, clock())) report.paid++;
          else log("paid a claim that was no longer queued", {claim: c.id, sig});
        } catch (e) {
          const f = classifyPayoutError(e);
          if (f.kind === "claimed") await recordPaid(c);
          else if (f.kind === "refused") {
            if (await store.reject(c.id, f.reason, clock())) report.rejected++;
          } else if (f.kind === "paused") wait(c.id);
          else if (f.kind === "fatal") throw new PayoutAlarm(f.reason);
          else {
            log("payout failed; will retry", {claim: c.id, reason: f.reason});
            await retryOrHold(c, f.reason);
          }
        }
      }
    }
    return summary(report);
  } catch (e) {
    if (e instanceof StopRun) return `${e.message}; stopped: ${summary(report)}`;
    throw e;
  } finally {
    await store.unlock(LOCK_NAME, owner).catch(() => undefined);
  }
}

/** Raw attempt details are kept this long; the web app's retention must match. */
export const PRIVACY_RETENTION_SECS = 30 * 86_400;

/** The daily 30-day reduction of attempt details. */
export async function runPrivacy(store: DropsStore, now = Math.floor(Date.now() / 1000)): Promise<string> {
  if (!(await store.attemptsTableExists())) return "no drops tables yet (the web app creates them on first use)";
  const n = await store.reduceAttempts(now - PRIVACY_RETENTION_SECS, now);
  const trails = (await store.sleighTrailExists()) ? await store.dropSleighTrails(now - PRIVACY_RETENTION_SECS) : 0;
  const out = n === 0 ? "no attempts older than 30 days to reduce" : `reduced ${n} attempt(s) older than 30 days`;
  return trails === 0 ? out : `${out}; deleted ${trails} sleigh walk reading(s)`;
}
