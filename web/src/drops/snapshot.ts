/**
 * The holder snapshot for "hold" conditions: every wallet holding at least the minimum of a token
 * when the drop goes live, read from the chain once and stored, so buying in afterwards doesn't
 * qualify. Token and Token-2022 accounts share the base layout: mint at 0, owner at 32, amount at 64.
 */
import {PublicKey, type Connection} from "@solana/web3.js";
import {ataOf} from "./program";
import type {DropsStore} from "./store";

/** A token with more holding accounts than this is too big to snapshot in one read. */
export const MAX_SNAPSHOT_ACCOUNTS = 100_000;

/** One page of a token's holders through Helius's `getTokenAccounts` (its token index, by mint). */
async function heliusPage(rpc: string, mint: string, page: number): Promise<{owner: string; amount: bigint}[]> {
  const r = await fetch(rpc, {
    method: "POST",
    headers: {"content-type": "application/json"},
    body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "getTokenAccounts", params: {mint, limit: 1_000, page}}),
  });
  const b = (await r.json()) as {result?: {token_accounts: {owner: string; amount: number | string}[]}; error?: {message: string}};
  if (b.result === undefined) throw new Error(b.error?.message ?? `getTokenAccounts ${r.status}`);
  return b.result.token_accounts.map((a) => ({owner: a.owner, amount: BigInt(a.amount)}));
}

/**
 * Every holding account of a token as (owner, amount). Helius refuses the plain read on the token
 * programs, so its token index is used there; other RPCs answer the plain read.
 */
async function holdings(conn: Connection, program: PublicKey, mint: PublicKey): Promise<{owner: string; amount: bigint}[]> {
  if (/helius/i.test(conn.rpcEndpoint)) {
    const out: {owner: string; amount: bigint}[] = [];
    for (let page = 1; ; page++) {
      const got = await heliusPage(conn.rpcEndpoint, mint.toBase58(), page);
      out.push(...got);
      if (out.length > MAX_SNAPSHOT_ACCOUNTS) throw new Error("too many holders to snapshot");
      if (got.length < 1_000) return out;
    }
  }
  const accounts = await conn.getProgramAccounts(program, {
    commitment: "confirmed",
    filters: [{memcmp: {offset: 0, bytes: mint.toBase58()}}],
    dataSlice: {offset: 32, length: 40},
  });
  return accounts
    .map((a) => Buffer.from(a.account.data))
    .filter((d) => d.length >= 40)
    .map((d) => ({owner: new PublicKey(d.subarray(0, 32)).toBase58(), amount: d.readBigUInt64LE(32)}));
}

/** Wallets holding at least `minimum` of the token, all their accounts added up. */
export async function holdersAtLeast(conn: Connection, mint: string, minimum: bigint): Promise<string[]> {
  const key = new PublicKey(mint);
  const info = await conn.getAccountInfo(key, "confirmed");
  if (info === null) throw new Error("no such mint");
  const all = await holdings(conn, info.owner, key);
  if (all.length > MAX_SNAPSHOT_ACCOUNTS) throw new Error("too many holders to snapshot");
  const per = new Map<string, bigint>();
  for (const h of all) per.set(h.owner, (per.get(h.owner) ?? 0n) + h.amount);
  return [...per.entries()].filter(([, v]) => v >= minimum).map(([w]) => w);
}

/** Takes a creation's snapshot if its conditions want one and it hasn't been taken. */
export async function takeSnapshot(store: DropsStore, conn: Connection, groupId: string, nowSecs: number): Promise<void> {
  const c = await store.getConditions(groupId);
  if (c === null || c.snapshotAt !== null || c.conditions.hold?.mode !== "snapshot") return;
  const wallets = await holdersAtLeast(conn, c.conditions.hold.mint, BigInt(c.conditions.hold.minimum));
  await store.addEligible(groupId, "snapshot", wallets);
  await store.setSnapshotTaken(groupId, nowSecs);
}

/** A wallet's balance of a token now, raw; null if it can't be read. */
export async function tokenHolding(conn: Connection, wallet: string, mint: string): Promise<bigint | null> {
  try {
    const info = await conn.getAccountInfo(new PublicKey(mint), "confirmed");
    if (info === null) return null;
    const b = await conn.getTokenAccountBalance(ataOf(new PublicKey(wallet), new PublicKey(mint), info.owner), "confirmed");
    return BigInt(b.value.amount);
  } catch (e) {
    // No token account: holds none.
    return /could not find account|Invalid param/i.test(String(e)) ? 0n : null;
  }
}
