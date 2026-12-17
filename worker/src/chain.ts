import bs58 from "bs58";
import {Connection, Keypair, PublicKey, Transaction, sendAndConfirmTransaction, type ParsedInstruction, type PartiallyDecodedInstruction} from "@solana/web3.js";
import type {ChainDrop, DropsChain} from "./payout.js";
import {ATA_PROGRAM, claimRecordAddress, decodeDrop, decodeDropsConfig, dropsConfigAddress, isClaimRecord, isNativeSol, isNftDrop, payoutInstruction, payoutNftInstruction, payoutSolInstruction} from "./program.js";

/**
 * The worker's Solana side.
 *
 *   SOLANA_RPC_URL             the RPC
 *   XMAS_DROPS_PROGRAM_ID      the deployed `xmas_drops` (base58)
 *   XMAS_DROPS_RELAYER_KEY     the relayer: `DropsConfig.payout_authority`, base58 or a JSON byte
 *                              array. Secret; never logged. It signs and pays every payout's fee
 *                              and fronts the rent the drop's buffer pays back.
 *   XMAS_DROPS_SETTLE_MINUTES  optional: how long a claim waits in the queue (default 2)
 */

function secret(v: string): Keypair {
  const t = v.trim();
  return Keypair.fromSecretKey(t.startsWith("[") ? Uint8Array.from(JSON.parse(t) as number[]) : bs58.decode(t));
}

export interface DropsEnv {
  readonly chain: DropsChain;
  readonly programId: string;
  readonly settleSecs: number;
}

export const REQUIRED_ENV = ["SOLANA_RPC_URL", "XMAS_DROPS_PROGRAM_ID", "XMAS_DROPS_RELAYER_KEY"] as const;

export function settleSecsFrom(env: NodeJS.ProcessEnv): number {
  const raw = (env["XMAS_DROPS_SETTLE_MINUTES"] ?? "").trim();
  const minutes = Number(raw);
  return raw !== "" && Number.isFinite(minutes) && minutes >= 0 ? Math.round(minutes * 60) : 2 * 60;
}

export function loadDropsEnv(env: NodeJS.ProcessEnv = process.env): {ok: true; drops: DropsEnv} | {ok: false; missing: string[]} {
  const missing = REQUIRED_ENV.filter((k) => (env[k] ?? "").trim() === "");
  if (missing.length > 0) return {ok: false, missing};
  let relayer: Keypair;
  try {
    relayer = secret(env["XMAS_DROPS_RELAYER_KEY"]!);
  } catch {
    // Never echo the value.
    throw new Error("XMAS_DROPS_RELAYER_KEY is not a valid Solana secret key (base58 or a JSON byte array)");
  }
  const programId = env["XMAS_DROPS_PROGRAM_ID"]!.trim();
  let program: PublicKey;
  try {
    program = new PublicKey(programId);
  } catch {
    throw new Error("XMAS_DROPS_PROGRAM_ID is not a valid base58 address");
  }
  const connection = new Connection(env["SOLANA_RPC_URL"]!.trim(), {commitment: "confirmed"});
  return {ok: true, drops: {chain: solanaDropsChain(connection, program, relayer), programId, settleSecs: settleSecsFrom(env)}};
}

const PAGE = 100;
/** Signatures in one page: a wallet or funder with this many is old and busy (a service). */
const BUSY = 1_000;

export function solanaDropsChain(connection: Connection, program: PublicKey, relayer: Keypair): DropsChain {
  const many = async (keys: PublicKey[]) => {
    const out: (Buffer | null)[] = [];
    for (let i = 0; i < keys.length; i += PAGE) {
      const infos = await connection.getMultipleAccountsInfo(keys.slice(i, i + PAGE), "confirmed");
      for (const a of infos) out.push(a === null ? null : (a.data as Buffer));
    }
    return out;
  };

  return {
    relayer: relayer.publicKey.toBase58(),

    async now() {
      try {
        const slot = await connection.getSlot("confirmed");
        return (await connection.getBlockTime(slot)) ?? Math.floor(Date.now() / 1000);
      } catch {
        return Math.floor(Date.now() / 1000);
      }
    },

    async config() {
      const a = await connection.getAccountInfo(dropsConfigAddress(program), "confirmed");
      const c = a === null ? null : decodeDropsConfig(a.data as Buffer);
      return c === null ? null : {payoutAuthority: c.payoutAuthority.toBase58(), paused: c.paused};
    },

    relayerBalance: () => connection.getBalance(relayer.publicKey, "confirmed"),

    async drops(pubkeys) {
      const data = await many(pubkeys.map((k) => new PublicKey(k)));
      const out = new Map<string, ChainDrop | null>();
      pubkeys.forEach((k, i) => {
        const d = data[i] ? decodeDrop(data[i]!) : null;
        out.set(k, d === null ? null : {claimLimit: d.claimLimit, claimed: d.claimed, opensAt: d.opensAt, expiresAt: d.expiresAt, paused: d.paused});
      });
      return out;
    },

    async claimRecords(pairs) {
      const data = await many(pairs.map((p) => claimRecordAddress(program, new PublicKey(p.drop), new PublicKey(p.wallet))));
      const out = new Set<string>();
      pairs.forEach((p, i) => {
        if (data[i] && isClaimRecord(data[i]!)) out.add(`${p.drop}:${p.wallet}`);
      });
      return out;
    },

    async paidSignature(drop, wallet) {
      const sigs = await connection.getSignaturesForAddress(claimRecordAddress(program, new PublicKey(drop), new PublicKey(wallet)), {limit: 20}, "confirmed");
      // Newest first; the record is created by its payout, so the oldest successful one.
      const ok = sigs.filter((s) => s.err === null);
      return ok.length === 0 ? null : ok[ok.length - 1]!.signature;
    },

    async pay(drop, wallet, nft) {
      if (isNftDrop(drop.tokenProgram)) {
        if (nft === undefined) throw new Error("an NFT drop needs its name and metadata");
        // The new NFT gets a fresh account, which has to sign its own creation.
        const asset = Keypair.generate();
        const tx = new Transaction().add(
          payoutNftInstruction({
            program,
            payoutAuthority: relayer.publicKey,
            drop: new PublicKey(drop.pubkey),
            collection: new PublicKey(drop.mint),
            asset: asset.publicKey,
            wallet: new PublicKey(wallet),
            name: nft.name,
            uri: nft.uri,
          }),
        );
        return sendAndConfirmTransaction(connection, tx, [relayer, asset], {commitment: "confirmed"});
      }
      const tx = new Transaction().add(
        isNativeSol(drop.mint)
          ? payoutSolInstruction({program, payoutAuthority: relayer.publicKey, drop: new PublicKey(drop.pubkey), wallet: new PublicKey(wallet)})
          : payoutInstruction({
              program,
              payoutAuthority: relayer.publicKey,
              drop: new PublicKey(drop.pubkey),
              mint: new PublicKey(drop.mint),
              tokenProgram: new PublicKey(drop.tokenProgram),
              wallet: new PublicKey(wallet),
            }),
      );
      return sendAndConfirmTransaction(connection, tx, [relayer], {commitment: "confirmed"});
    },

    async firstFunder(wallet) {
      const key = new PublicKey(wallet);
      const sigs = await connection.getSignaturesForAddress(key, {limit: BUSY}, "confirmed");
      if (sigs.length === 0 || sigs.length >= BUSY) return null;
      const tx = await connection.getParsedTransaction(sigs[sigs.length - 1]!.signature, {maxSupportedTransactionVersion: 0, commitment: "confirmed"});
      if (tx === null) return null;
      return funderIn(tx.transaction.message.instructions, tx.meta?.innerInstructions ?? [], wallet) ?? feePayerOf(tx.transaction.message.accountKeys, wallet);
    },

    async isBusy(funder) {
      return (await connection.getSignaturesForAddress(new PublicKey(funder), {limit: BUSY}, "confirmed")).length >= BUSY;
    },

    async holding(wallet, mint) {
      try {
        const mintKey = new PublicKey(mint);
        const info = await connection.getAccountInfo(mintKey, "confirmed");
        if (info === null) return null;
        // The wallet's associated token account under whichever token program owns the mint.
        const ata = PublicKey.findProgramAddressSync([new PublicKey(wallet).toBuffer(), info.owner.toBuffer(), mintKey.toBuffer()], ATA_PROGRAM)[0];
        const acct = await connection.getAccountInfo(ata, "confirmed");
        if (acct === null) return 0n;
        // A token account's amount is a u64 at offset 64 (after mint and owner), on Token and Token-2022.
        return Buffer.from(acct.data).readBigUInt64LE(64);
      } catch {
        return null;
      }
    },
  };
}

type Ix = ParsedInstruction | PartiallyDecodedInstruction;

/** The sender of the first System Program transfer (or account creation) that gave `wallet` SOL. */
export function funderIn(top: readonly Ix[], inner: readonly {instructions: readonly Ix[]}[], wallet: string): string | null {
  for (const ix of [...top, ...inner.flatMap((i) => i.instructions)]) {
    if (!("parsed" in ix) || ix.program !== "system") continue;
    const p = ix.parsed as {type?: string; info?: Record<string, unknown>};
    const info = p.info ?? {};
    const to = info["destination"] ?? info["newAccount"];
    const from = info["source"];
    if ((p.type === "transfer" || p.type === "transferWithSeed" || p.type === "createAccount") && to === wallet && typeof from === "string" && from !== wallet) return from;
  }
  return null;
}

function feePayerOf(keys: readonly {pubkey: PublicKey}[], wallet: string): string | null {
  const payer = keys[0]?.pubkey.toBase58() ?? null;
  return payer !== null && payer !== wallet ? payer : null;
}
