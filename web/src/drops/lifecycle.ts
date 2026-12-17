/**
 * A drop after it is live: ending it early, closing it to take back what is left, and keeping the
 * database in step with the chain afterwards. The funding wallet signs each transaction; the site
 * only builds them and then re-reads the `Drop` account (`syncDrop`).
 */
import {PublicKey, Transaction, type Connection} from "@solana/web3.js";
import {isNativeSol, isNftDrop} from "./mint";
import {ataOf, closeDropInstruction, closeSolDropInstruction, decodeDrop, endEarlyInstruction, pauseDropInstruction, type DropAccount} from "./program";
import type {ClaimRow, DropRow, DropsStore} from "./store";

/** The drop's account: null once closed, "error" when the chain could not be read. */
export async function readDropAccount(conn: Connection, pubkey: string): Promise<DropAccount | null | "error"> {
  try {
    const info = await conn.getAccountInfo(new PublicKey(pubkey), "confirmed");
    return info === null ? null : decodeDrop(Buffer.from(info.data));
  } catch {
    return "error";
  }
}

/** What is still in the drop (raw units), or null when unknown or closed. */
export async function vaultLeft(conn: Connection, drop: DropRow): Promise<string | null> {
  if (isNftDrop(drop.tokenProgram)) {
    // An NFT drop holds nothing to give back but SOL: "left" is the NFTs still to mint.
    const acct = await readDropAccount(conn, drop.pubkey);
    return acct === null || acct === "error" ? null : String(Math.max(0, acct.claimLimit - acct.claimed));
  }
  if (isNativeSol(drop.mint)) {
    // A SOL drop holds its deposit itself: what's still owed to the claims left.
    const acct = await readDropAccount(conn, drop.pubkey);
    return acct === null || acct === "error" ? null : (acct.amountPerClaim * BigInt(Math.max(0, acct.claimLimit - acct.claimed))).toString();
  }
  try {
    const b = await conn.getTokenAccountBalance(ataOf(new PublicKey(drop.pubkey), new PublicKey(drop.mint), new PublicKey(drop.tokenProgram)), "confirmed");
    return b.value.amount;
  } catch {
    return null;
  }
}

/** Can no longer pay, so it may be closed: past its end, or every claim paid on chain. */
export const finishedOnChain = (d: DropAccount, nowSecs: number) => nowSecs >= d.expiresAt || d.claimed >= d.claimLimit;

type Ix = Parameters<Transaction["add"]>[0];

async function unsigned(conn: Connection, feePayer: PublicKey, ixs: Ix | readonly Ix[]): Promise<string> {
  const tx = new Transaction({feePayer, ...(await conn.getLatestBlockhash("confirmed"))});
  for (const ix of Array.isArray(ixs) ? ixs : [ixs]) tx.add(ix as Ix);
  return tx.serialize({requireAllSignatures: false, verifySignatures: false}).toString("base64");
}

/** A place with several prizes is several `Drop`s: one transaction acts on them all. */
const asList = (d: DropRow | readonly DropRow[]): readonly DropRow[] => (Array.isArray(d) ? d : [d as DropRow]);

/** `pause_drop` for each of the place's `Drop`s, signed by `authority` (the funding wallet, or the program's admin). */
export function pauseTransaction(conn: Connection, program: PublicKey, authority: PublicKey, drops: DropRow | readonly DropRow[], paused: boolean): Promise<string> {
  return unsigned(conn, authority, asList(drops).map((d) => pauseDropInstruction(program, authority, new PublicKey(d.pubkey), paused)));
}

export function endEarlyTransaction(conn: Connection, program: PublicKey, drops: DropRow | readonly DropRow[]): Promise<string> {
  const list = asList(drops);
  const creator = new PublicKey(list[0]!.creator);
  return unsigned(conn, creator, list.map((d) => endEarlyInstruction(program, creator, new PublicKey(d.pubkey))));
}

function closeInstruction(program: PublicKey, creator: PublicKey, drop: DropRow): Ix {
  if (isNativeSol(drop.mint) || isNftDrop(drop.tokenProgram)) return closeSolDropInstruction({program, authority: creator, creator, drop: new PublicKey(drop.pubkey)});
  return closeDropInstruction({program, authority: creator, creator, drop: new PublicKey(drop.pubkey), mint: new PublicKey(drop.mint), tokenProgram: new PublicKey(drop.tokenProgram)});
}

/**
 * Closes the place's `Drop`s in one transaction. Several prizes' closes may not fit in one (each
 * token close names about ten accounts): then it falls back to the first alone, and the rest are
 * closed with another tap.
 */
export async function closeTransaction(conn: Connection, program: PublicKey, drops: DropRow | readonly DropRow[]): Promise<string> {
  const list = asList(drops);
  const creator = new PublicKey(list[0]!.creator);
  try {
    return await unsigned(conn, creator, list.map((d) => closeInstruction(program, creator, d)));
  } catch (e) {
    if (list.length === 1) throw e;
    return unsigned(conn, creator, closeInstruction(program, creator, list[0]!));
  }
}

/**
 * Brings the row in line with the chain: the end as the chain has it (after `end_early`), and
 * `closed` once the account is gone. A drop that never went live is left alone.
 */
export async function syncDrop(store: DropsStore, conn: Connection, drop: DropRow, nowSecs: number): Promise<DropRow> {
  if (drop.status === "pending" || drop.status === "abandoned" || drop.status === "closed") return drop;
  const acct = await readDropAccount(conn, drop.pubkey);
  if (acct === "error") return drop;
  if (acct === null) {
    await store.setDropStatus(drop.id, "closed", nowSecs);
    return {...drop, status: "closed"};
  }
  if (acct.expiresAt !== drop.expiresAt) {
    await store.setDropExpiry(drop.id, acct.expiresAt, nowSecs);
    return {...drop, expiresAt: acct.expiresAt};
  }
  return drop;
}

/** The team's numbers for one drop. */
export function dropStats(claims: readonly ClaimRow[]) {
  const live = claims.filter((c) => c.status !== "rejected");
  return {
    paid: live.filter((c) => c.status === "paid").length,
    queued: live.filter((c) => c.status === "queued").length,
    held: live.filter((c) => c.status === "held").length,
    rejected: claims.length - live.length,
    claimers: new Set(live.map((c) => c.wallet)).size,
    xVerified: live.filter((c) => c.xAccount != null).length,
  };
}

const csvCell = (v: string | number | null) => {
  const s = v === null ? "" : String(v);
  return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? `"${s.replace(/"/g, '""').replace(/^([=+\-@])/, "'$1")}"` : s;
};

/** Claimers as CSV: one row per claim that was not rejected, oldest first. */
export function claimersCsv(_drop: DropRow, claims: readonly ClaimRow[]): string {
  const rows = claims
    .filter((c) => c.status !== "rejected")
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((c) => [c.dropId, c.wallet, c.xAccount ?? null, new Date(c.createdAt * 1000).toISOString(), c.status, c.paidSig].map(csvCell).join(","));
  return ["drop,wallet,x_account_id,claimed_at,status,payout_signature", ...rows].join("\n") + "\n";
}

/** Claims (not rejected) per hour, oldest first; hours are unix seconds. */
export function claimsPerHour(claims: readonly ClaimRow[]): {hour: number; count: number}[] {
  const per = new Map<number, number>();
  for (const c of claims) {
    if (c.status === "rejected") continue;
    const h = Math.floor(c.createdAt / 3_600) * 3_600;
    per.set(h, (per.get(h) ?? 0) + 1);
  }
  return [...per.entries()].sort((a, b) => a[0] - b[0]).map(([hour, count]) => ({hour, count}));
}
