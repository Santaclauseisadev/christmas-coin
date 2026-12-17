/**
 * Drops on chain: the RPC reads the server needs (config, drop accounts, a wallet's oldest
 * transaction), fresh drop ids, and the `create_drop` transactions the quote key co-signs.
 */
import {randomBytes} from "node:crypto";
import {Connection, Keypair, PublicKey, Transaction, type TransactionInstruction} from "@solana/web3.js";
import {grossDeposit, NATIVE_SOL, type ScreenedMint} from "./mint";
import {createCollectionInstruction, createDropInstruction, createNftDropInstruction, createSolDropInstruction, decodeDrop, decodeDropsConfig, dropAddress, dropsConfigAddress, type DropsConfigAccount} from "./program";

let cachedConnection: {url: string; conn: Connection} | null = null;

export function dropsConnection(url: string | null): Connection | null {
  if (url === null) return null;
  if (cachedConnection?.url !== url) cachedConnection = {url, conn: new Connection(url, "confirmed")};
  return cachedConnection.conn;
}

export async function readDropsConfig(conn: Connection, program: PublicKey): Promise<DropsConfigAccount | null> {
  const info = await conn.getAccountInfo(dropsConfigAddress(program));
  return info === null || !info.owner.equals(program) ? null : decodeDropsConfig(info.data);
}

/**
 * The oldest transaction time of `wallet` that can be found, newest-first in pages of 1,000: it
 * stops at the first page whose oldest entry is at or before `cutoff` (old enough is all the
 * wallet-age check needs), or after a few pages. Null for a wallet with no transactions; "error"
 * when the RPC fails.
 */
export async function walletFirstTx(conn: Connection, wallet: string, cutoff: number, maxPages = 3): Promise<number | null | "error"> {
  try {
    const owner = new PublicKey(wallet);
    let before: string | undefined;
    let oldest: number | null = null;
    for (let page = 0; page < maxPages; page++) {
      const sigs = await conn.getSignaturesForAddress(owner, before === undefined ? {limit: 1000} : {limit: 1000, before});
      if (sigs.length === 0) break;
      for (const s of sigs) if (s.blockTime != null && (oldest === null || s.blockTime < oldest)) oldest = s.blockTime;
      if ((oldest !== null && oldest <= cutoff) || sigs.length < 1000) break;
      before = sigs.at(-1)!.signature;
    }
    return oldest;
  } catch {
    return "error";
  }
}

/** Which of these ids already have a `Drop` account on chain for this creator. */
export async function dropsOnChain(conn: Connection, program: PublicKey, creator: PublicKey, ids: readonly bigint[]): Promise<boolean[]> {
  const out: boolean[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const infos = await conn.getMultipleAccountsInfo(chunk.map((id) => dropAddress(program, creator, id)));
    infos.forEach((info, j) => {
      const d = info === null || !info.owner.equals(program) ? null : decodeDrop(info.data);
      out.push(d !== null && d.dropId === chunk[j] && d.creator.equals(creator));
    });
  }
  return out;
}

/** A random drop id below 2^53 (safe in JavaScript and JSON), never zero. */
export function randomDropId(): bigint {
  const b = randomBytes(8);
  return (b.readBigUInt64BE(0) & ((1n << 53n) - 1n)) | 1n;
}

/**
 * A drop id never used before: not in the database (every id ever handed out stays there, in any
 * status) and with no account on chain. A reused id would block every wallet that claimed it
 * before (claim records are never closed), so freshness is checked both ways.
 */
export async function freshDropId(taken: (id: string) => Promise<boolean>, onChain: (id: bigint) => Promise<boolean>, random: () => bigint = randomDropId): Promise<bigint> {
  for (let tries = 0; tries < 40; tries++) {
    const id = random();
    if (id <= 0n || (await taken(id.toString()))) continue;
    if (await onChain(id)) continue;
    return id;
  }
  throw new Error("could not find a fresh drop id");
}

/** `n` fresh drop ids, all different (see `freshDropId`). */
export async function freshDropIds(n: number, taken: (id: string) => Promise<boolean>, onChain: (id: bigint) => Promise<boolean>, random: () => bigint = randomDropId): Promise<bigint[]> {
  const out: bigint[] = [];
  for (let tries = 0; out.length < n; tries++) {
    if (tries > n * 20 + 20) throw new Error("could not find fresh drop ids");
    const id = random();
    if (id <= 0n || out.includes(id) || (await taken(id.toString()))) continue;
    if (await onChain(id)) continue;
    out.push(id);
  }
  return out;
}

/** One on-chain `Drop` to create: a place's prize. */
export interface CreateLocation {
  readonly dropId: bigint;
  readonly claimLimit: number;
}

export interface BuiltCreate {
  /** Base64 wire transaction, signed by the quote key, for the admin's wallet to sign and send. */
  readonly transaction: string;
  readonly dropIds: readonly string[];
}

const MAX_TX = 1232;

function wireSize(ixs: readonly TransactionInstruction[], payer: PublicKey, blockhash: string): number {
  const tx = new Transaction({feePayer: payer, recentBlockhash: blockhash});
  tx.add(...ixs);
  const msg = tx.serializeMessage();
  // Two signers (admin and quote key): a compact-u16 count and 64 bytes each.
  return 1 + 64 * 2 + msg.length;
}

/**
 * One `create_drop` (`create_sol_drop` for SOL, `create_nft_drop` for an NFT prize) per place of one
 * prize, packed greedily into as few transactions as fit 1,232 bytes, each partly signed by the
 * quote key, for the admin's wallet to sign and send. The admin pays the network fee, the deposit
 * and the per-claim buffer; the fee field is always 0.
 */
export function buildCreateTransactions(args: {
  program: PublicKey;
  quoteKey: Keypair;
  creator: PublicKey;
  mintAddress: PublicKey;
  mint: ScreenedMint;
  treasury: PublicKey;
  amountPerClaim: bigint;
  opensAt: number;
  expiresAt: number;
  bufferPerClaim: bigint;
  locations: readonly CreateLocation[];
  blockhash: string;
  /**
   * An NFT prize: its collection (signs the transaction that creates it) and, when `create`, the
   * Core collection is made first, naming every place (`delegates`) as an update delegate.
   */
  nft?: {collection: Keypair; create: boolean; name: string; uri: string; maxSupply: number; delegates: readonly PublicKey[]};
}): BuiltCreate[] {
  const sol = args.mint.tokenProgram.equals(NATIVE_SOL);
  const nft = args.nft;
  const params = (l: CreateLocation) => ({
    dropId: l.dropId,
    amountPerClaim: nft !== undefined ? 1n : args.amountPerClaim,
    claimLimit: l.claimLimit,
    opensAt: args.opensAt,
    expiresAt: args.expiresAt,
    // SOL and NFT drops' deposits are worked out by the program itself.
    deposit: sol || nft !== undefined ? 0n : grossDeposit(args.amountPerClaim * BigInt(l.claimLimit), args.mint.fee),
    feeLamports: 0n,
    bufferPerClaim: args.bufferPerClaim,
  });
  const common = {program: args.program, creator: args.creator, quoteAuthority: args.quoteKey.publicKey, treasury: args.treasury};
  const ixFor = (l: CreateLocation) =>
    nft !== undefined
      ? createNftDropInstruction({...common, collection: nft.collection.publicKey, params: params(l)})
      : sol
        ? createSolDropInstruction({...common, params: params(l)})
        : createDropInstruction({...common, mint: args.mintAddress, tokenProgram: args.mint.tokenProgram, params: params(l)});
  // The collection goes first, in the first transaction, which it signs too (64 more bytes).
  const collectionIx =
    nft !== undefined && nft.create ? createCollectionInstruction({collection: nft.collection.publicKey, creator: args.creator, delegates: nft.delegates, maxSupply: nft.maxSupply, name: nft.name, uri: nft.uri}) : null;
  const ixsOf = (batch: readonly CreateLocation[], first: boolean) => [...(first && collectionIx !== null ? [collectionIx] : []), ...batch.map(ixFor)];
  const sizeOf = (batch: readonly CreateLocation[], first: boolean) => wireSize(ixsOf(batch, first), args.creator, args.blockhash) + (first && collectionIx !== null ? 65 : 0);
  const batches: CreateLocation[][] = [];
  let current: CreateLocation[] = [];
  for (const l of args.locations) {
    const trial = [...current, l];
    if (current.length > 0 && sizeOf(trial, batches.length === 0) > MAX_TX) {
      batches.push(current);
      current = [l];
    } else current = trial;
  }
  if (current.length > 0) batches.push(current);
  return batches.map((batch, i) => {
    const tx = new Transaction({feePayer: args.creator, recentBlockhash: args.blockhash});
    tx.add(...ixsOf(batch, i === 0));
    if (i === 0 && collectionIx !== null) tx.partialSign(args.quoteKey, nft!.collection);
    else tx.partialSign(args.quoteKey);
    const wire = tx.serialize({requireAllSignatures: false, verifySignatures: false});
    if (wire.length > MAX_TX) throw new Error(`create_drop transaction is ${wire.length} bytes`);
    return {transaction: wire.toString("base64"), dropIds: batch.map((l) => l.dropId.toString())};
  });
}
