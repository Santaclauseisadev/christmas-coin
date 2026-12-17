/**
 * Funding sleigh pots (team only): one ordinary SOL drop (`create_sol_drop`) per UTC day, built with
 * the same machinery as any drop (fresh ids, `pending` rows, transactions co-signed by the quote key
 * for the admin's wallet, then POST /api/drops/confirm per pot). Each pot:
 *
 *   - opens at 00:00 UTC on its day and expires 24 hours later (today's pot may open in the past);
 *   - pays the settings' prize per claim, `claim_limit` = the day's budget / the prize;
 *   - is a `drops` row of type `sleigh_pot`, tier `sleigh`, at 0, 0 (it has no place of its own and
 *     is never listed), titled "Sleigh pot YYYY-MM-DD";
 *   - carries the Christmas Coin hold condition (checked when spawning, claiming and paying).
 */
import {randomUUID} from "node:crypto";
import {PublicKey} from "@solana/web3.js";
import {buildCreateTransactions, freshDropIds, type BuiltCreate} from "./chain";
import {ABANDON_SECS, type ChainReads, type Outcome} from "./create";
import {bufferPerClaim, NATIVE_SOL, screenMint, SOL_SCREENED} from "./mint";
import {dropAddress} from "./program";
import {dayStart, DAY_SECS, MIN_PRIZE_LAMPORTS, potClaimLimit, potTitle, SLEIGH_MAX_USD, SLEIGH_MIN_USD, sleighPrizeLamports, utcDay, type SleighSettings} from "./sleigh";
import type {DropRow, DropsStore} from "./store";

export const MAX_POT_DAYS = 31;
const bad = (status: number, ...errors: string[]) => ({ok: false, status, errors}) as const;

export interface FundRequest {
  readonly startDay: string;
  readonly days: number;
  readonly lamportsPerDay: bigint;
  /** Christmas Coin a wallet must hold, as typed (whole tokens, decimals allowed). */
  readonly holdMinimum: string;
}

/** Reads the "Fund pots" form: {startDate, days, solPerDay, holdMinimum}. */
export function parseFundRequest(raw: unknown): {ok: true; value: FundRequest} | {ok: false; errors: string[]} {
  const b = (raw ?? {}) as Record<string, unknown>;
  const errors: string[] = [];
  const startDay = typeof b.startDate === "string" ? b.startDate.trim() : "";
  if (dayStart(startDay) === null) errors.push("Give the first day as YYYY-MM-DD.");
  if (!Number.isInteger(b.days) || (b.days as number) < 1 || (b.days as number) > MAX_POT_DAYS) errors.push(`Fund 1 to ${MAX_POT_DAYS} days at a time.`);
  const sol = typeof b.solPerDay === "string" ? b.solPerDay.trim() : typeof b.solPerDay === "number" ? String(b.solPerDay) : "";
  let lamports = 0n;
  const m = /^(\d{1,7})(?:\.(\d{1,9}))?$/.exec(sol);
  if (m === null) errors.push("Give the SOL per day, e.g. 0.5.");
  else lamports = BigInt(m[1]!) * 1_000_000_000n + BigInt((m[2] ?? "").padEnd(9, "0") || "0");
  if (m !== null && lamports <= 0n) errors.push("The SOL per day must be above zero.");
  const holdMinimum = typeof b.holdMinimum === "string" ? b.holdMinimum.trim() : typeof b.holdMinimum === "number" ? String(b.holdMinimum) : "";
  if (!/^\d{1,15}(\.\d{1,12})?$/.test(holdMinimum) || Number(holdMinimum) <= 0) errors.push("Give how much Christmas Coin a wallet must hold, above zero.");
  if (errors.length > 0) return {ok: false, errors};
  return {ok: true, value: {startDay, days: b.days as number, lamportsPerDay: lamports, holdMinimum}};
}

/** Whole tokens as raw units; null if there are more decimals than the token has. */
export function rawUnits(text: string, decimals: number): bigint | null {
  const [w, f = ""] = text.split(".");
  if (f.length > decimals) return null;
  return BigInt(w!) * 10n ** BigInt(decimals) + BigInt(f.padEnd(decimals, "0") || "0");
}

export interface PotDeps {
  readonly store: DropsStore;
  readonly chain: ChainReads;
  readonly creator: string;
  readonly nowSecs: number;
  readonly program: PublicKey;
  readonly quoteKey: import("@solana/web3.js").Keypair;
  /** Christmas Coin's mint (`NEXT_PUBLIC_TOKEN_MINT`); required. */
  readonly coinMint: string | null;
  readonly settings: SleighSettings;
  /** SOL's USD price now (`price.ts`); the prize is `settings.prizeUsd` worth of SOL. Null: unknown. */
  readonly solUsd: number | null;
}

export interface PreparedPots {
  readonly pots: readonly {day: string; groupId: string; id: string; claimLimit: number; lamports: string}[];
  readonly transactions: readonly BuiltCreate[];
  readonly lastValidBlockHeight: number;
  /** SOL the wallet needs besides network fees: every pot's prizes and buffers. */
  readonly lamportsNeeded: string;
  readonly notes: readonly string[];
}

/** A pot already set up for a day (live, or pending and not yet given up). */
export function potBlocksDay(p: DropRow, nowSecs: number): boolean {
  if (p.status === "abandoned" || p.status === "closed") return false;
  return !(p.status === "pending" && p.createdAt + ABANDON_SECS < nowSecs);
}

export async function prepareSleighPots(body: unknown, deps: PotDeps): Promise<Outcome<PreparedPots>> {
  const v = parseFundRequest(body);
  if (!v.ok) return bad(400, ...v.errors);
  const req = v.value;
  if (deps.coinMint === null) return bad(503, "NEXT_PUBLIC_TOKEN_MINT (the Christmas Coin mint) is not set on the server: sleigh pots are for holders.");
  const config = await deps.chain.config();
  if (config === null) return bad(503, "The drops program isn't set up on chain yet.");
  if (config.paused) return bad(503, "New drops are paused on chain right now.");
  if (!config.quoteAuthority.equals(deps.quoteKey.publicKey)) return bad(503, "The server's quote key doesn't match the program's config. Check XMAS_DROPS_QUOTE_KEY.");

  if (deps.solUsd === null) return bad(503, "SOL's price couldn't be read just now, so the prize can't be set in dollars. Try again in a minute.");
  const priced = sleighPrizeLamports(deps.settings.prizeUsd, deps.solUsd);
  if (priced === null) return bad(400, `The prize must be $${SLEIGH_MIN_USD} to $${SLEIGH_MAX_USD} per claim.`);
  const prize = priced.lamports;
  const prizeUsd = priced.usd;
  if (prize < MIN_PRIZE_LAMPORTS) return bad(400, "The prize per claim must be at least 0.001 SOL.");
  const claimLimit = potClaimLimit(req.lamportsPerDay, prize);
  if (claimLimit < 1) return bad(400, `${Number(req.lamportsPerDay) / 1e9} SOL a day doesn't cover one prize of ${Number(prize) / 1e9} SOL.`);

  // The hold condition: the coin's own mint, its decimals from chain.
  const coin = await deps.chain.mint(new PublicKey(deps.coinMint));
  if (coin === null) return bad(400, "The Christmas Coin mint wasn't found on chain.");
  const screened = screenMint(coin.owner, coin.data, true);
  if (!screened.ok) return bad(400, `The Christmas Coin mint didn't check out: ${screened.reason}`);
  const minimum = rawUnits(req.holdMinimum, screened.mint.decimals);
  if (minimum === null || minimum <= 0n) return bad(400, `Christmas Coin has ${screened.mint.decimals} decimals; give the holding with at most that many.`);

  // The days: none already funded, none already over.
  const first = dayStart(req.startDay)!;
  const days = Array.from({length: req.days}, (_, i) => first + i * DAY_SECS);
  const existing = await deps.store.sleighPots(first);
  const errors: string[] = [];
  for (const d of days) {
    if (d + DAY_SECS <= deps.nowSecs + 3_600) errors.push(`${utcDay(d)} is over (or ends within the hour).`);
    else if (existing.some((p) => p.opensAt === d && potBlocksDay(p, deps.nowSecs))) errors.push(`${utcDay(d)} already has a sleigh pot.`);
  }
  if (errors.length > 0) return bad(409, ...errors);

  const creator = new PublicKey(deps.creator);
  const buffer = bufferPerClaim(SOL_SCREENED);
  const perPot = (prize + buffer) * BigInt(claimLimit);
  const need = perPot * BigInt(days.length);
  const have = await deps.chain.lamports(creator);
  if (have !== null && have < need) return bad(400, `This wallet holds ${Number(have) / 1e9} SOL; ${days.length} pot${days.length === 1 ? "" : "s"} need ${Number(need) / 1e9} SOL plus network fees.`);

  const ids = await freshDropIds(
    days.length,
    (x) => deps.store.dropIdTaken(x),
    async (x) => (await deps.chain.existing(creator, [x]))[0] === true,
  );
  const rows: DropRow[] = days.map((d, i) => ({
    id: ids[i]!.toString(),
    groupId: randomUUID(),
    place: 0,
    pubkey: dropAddress(deps.program, creator, ids[i]!).toBase58(),
    creator: deps.creator,
    mint: NATIVE_SOL.toBase58(),
    tokenProgram: SOL_SCREENED.tokenProgram.toBase58(),
    tier: "sleigh",
    type: "sleigh_pot",
    codeKind: null,
    title: potTitle(utcDay(d)),
    lat: 0,
    lng: 0,
    radiusM: deps.settings.claimRadiusM,
    country: "ZZ",
    amountPerClaim: prize.toString(),
    claimLimit,
    opensAt: d,
    expiresAt: d + DAY_SECS,
    allowXMulti: false,
    rotatingSecret: null,
    bufferPerClaim: buffer.toString(),
    status: "pending",
    imageUrl: null,
    createdAt: deps.nowSecs,
    updatedAt: deps.nowSecs,
  }));
  if (!(await deps.store.insertDrops(rows))) return bad(409, "Those drop ids were just taken. Try again.");
  for (const r of rows) await deps.store.setConditions(r.groupId, {hold: {mint: deps.coinMint, minimum: minimum.toString(), mode: "claim"}, xOnly: false, allowlist: false}, deps.nowSecs);

  const {blockhash, lastValidBlockHeight} = await deps.chain.blockhash();
  const transactions = rows.flatMap((r) =>
    buildCreateTransactions({
      program: deps.program,
      quoteKey: deps.quoteKey,
      creator,
      mintAddress: NATIVE_SOL,
      mint: SOL_SCREENED,
      treasury: config.treasury,
      amountPerClaim: prize,
      opensAt: r.opensAt,
      expiresAt: r.expiresAt,
      bufferPerClaim: buffer,
      locations: [{dropId: BigInt(r.id), claimLimit}],
      blockhash,
    }),
  );
  return {
    ok: true,
    value: {
      pots: rows.map((r) => ({day: utcDay(r.opensAt), groupId: r.groupId, id: r.id, claimLimit, lamports: perPot.toString()})),
      transactions,
      lastValidBlockHeight,
      lamportsNeeded: need.toString(),
      notes: [
        `Each pot pays up to ${claimLimit} people: one sleigh prize each of ${Number(prize) / 1e9} SOL (about $${prizeUsd.toFixed(2)} at today's SOL price), one per wallet and X account.`,
        "Unclaimed SOL comes back when you close a pot after its day ends.",
      ],
    },
  };
}
