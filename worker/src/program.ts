import {PublicKey, SystemProgram, TransactionInstruction} from "@solana/web3.js";

/**
 * The parts of the `xmas_drops` program the worker uses: the `payout`, `payout_sol` and
 * `payout_nft` instructions, the PDAs they touch, and the `Drop` / `DropsConfig` decoders. Built by hand (no
 * Anchor client at runtime) and checked against `idl/xmas_drops.json` in the tests. The program id
 * always comes from the environment (XMAS_DROPS_PROGRAM_ID), never from the IDL.
 */

export const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

/** Anchor discriminators: they depend on the instruction and account names only. */
const DISC = {
  payout: Buffer.from([149, 140, 194, 236, 174, 189, 6, 239]),
  payoutSol: Buffer.from([229, 13, 241, 65, 163, 224, 141, 181]),
  payoutNft: Buffer.from([86, 87, 2, 192, 130, 199, 184, 178]),
  dropAccount: Buffer.from([56, 174, 80, 200, 182, 146, 223, 35]),
  configAccount: Buffer.from([19, 193, 142, 28, 218, 52, 0, 56]),
  claimRecordAccount: Buffer.from([57, 229, 0, 9, 65, 62, 96, 7]),
};
export const DROPS_DISCRIMINATORS = DISC;

export const dropsConfigAddress = (program: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("drops_config")], program)[0];
export const claimRecordAddress = (program: PublicKey, drop: PublicKey, wallet: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("claim"), drop.toBuffer(), wallet.toBuffer()], program)[0];
export const eventAuthorityAddress = (program: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("__event_authority")], program)[0];
export const ataOf = (owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey) =>
  PublicKey.findProgramAddressSync([owner.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()], ATA_PROGRAM)[0];

const key = (pubkey: PublicKey, isWritable: boolean, isSigner = false) => ({pubkey, isWritable, isSigner});

/**
 * `payout`: the relayer sends `amount_per_claim` of an SPL or Token-2022 token from the drop's
 * vault to `wallet`. The program creates the wallet's token account if it is missing (idempotent)
 * and the `ClaimRecord` that makes a second payout to the same wallet impossible.
 */
export function payoutInstruction(args: {
  program: PublicKey;
  payoutAuthority: PublicKey;
  drop: PublicKey;
  mint: PublicKey;
  tokenProgram: PublicKey;
  wallet: PublicKey;
}): TransactionInstruction {
  const {program, drop, mint, tokenProgram, wallet} = args;
  return new TransactionInstruction({
    programId: program,
    keys: [
      key(args.payoutAuthority, true, true),
      key(dropsConfigAddress(program), false),
      key(drop, true),
      key(ataOf(drop, mint, tokenProgram), true),
      key(mint, false),
      key(wallet, false),
      key(ataOf(wallet, mint, tokenProgram), true),
      key(claimRecordAddress(program, drop, wallet), true),
      key(tokenProgram, false),
      key(ATA_PROGRAM, false),
      key(SystemProgram.programId, false),
      key(eventAuthorityAddress(program), false),
      key(program, false),
    ],
    data: Buffer.from(DISC.payout),
  });
}

/** A drop that pays native SOL stores the System Program's address as its mint. */
export const NATIVE_SOL = SystemProgram.programId;
export const isNativeSol = (mint: string) => mint === NATIVE_SOL.toBase58();

/** `payout_sol`: the relayer pays a SOL drop's `amount_per_claim` straight to `wallet`. */
export function payoutSolInstruction(args: {program: PublicKey; payoutAuthority: PublicKey; drop: PublicKey; wallet: PublicKey}): TransactionInstruction {
  const {program, drop, wallet} = args;
  return new TransactionInstruction({
    programId: program,
    keys: [
      key(args.payoutAuthority, true, true),
      key(dropsConfigAddress(program), false),
      key(drop, true),
      key(wallet, true),
      key(claimRecordAddress(program, drop, wallet), true),
      key(SystemProgram.programId, false),
      key(eventAuthorityAddress(program), false),
      key(program, false),
    ],
    data: Buffer.from(DISC.payoutSol),
  });
}

/** Metaplex Core. An NFT drop stores it as its `token_program`; its `mint` is the collection. */
export const MPL_CORE = new PublicKey("CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d");
export const isNftDrop = (tokenProgram: string) => tokenProgram === MPL_CORE.toBase58();

/** A borsh string: u32 little-endian length, then the UTF-8 bytes. */
const borshStr = (s: string) => {
  const b = Buffer.from(s, "utf8");
  const n = Buffer.alloc(4);
  n.writeUInt32LE(b.length);
  return Buffer.concat([n, b]);
};

/**
 * `payout_nft`: mints "<name> #<n>" into the drop's collection, owned by `wallet`. `asset` is a
 * fresh keypair for the new NFT and must sign the transaction too.
 */
export function payoutNftInstruction(args: {program: PublicKey; payoutAuthority: PublicKey; drop: PublicKey; collection: PublicKey; asset: PublicKey; wallet: PublicKey; name: string; uri: string}): TransactionInstruction {
  const {program, drop, wallet} = args;
  return new TransactionInstruction({
    programId: program,
    keys: [
      key(args.payoutAuthority, true, true),
      key(dropsConfigAddress(program), false),
      key(drop, true),
      key(args.collection, true),
      key(args.asset, true, true),
      key(wallet, false),
      key(claimRecordAddress(program, drop, wallet), true),
      key(MPL_CORE, false),
      key(SystemProgram.programId, false),
      key(eventAuthorityAddress(program), false),
      key(program, false),
    ],
    data: Buffer.concat([DISC.payoutNft, borshStr(args.name), borshStr(args.uri)]),
  });
}

export interface DropsConfigAccount {
  readonly admin: PublicKey;
  readonly payoutAuthority: PublicKey;
  readonly quoteAuthority: PublicKey;
  readonly treasury: PublicKey;
  readonly paused: boolean;
}

export function decodeDropsConfig(data: Buffer): DropsConfigAccount | null {
  if (data.length < 8 + 32 * 4 + 2 || !data.subarray(0, 8).equals(DISC.configAccount)) return null;
  const k = (o: number) => new PublicKey(data.subarray(o, o + 32));
  return {admin: k(8), payoutAuthority: k(40), quoteAuthority: k(72), treasury: k(104), paused: data[136] === 1};
}

export interface DropAccount {
  readonly creator: PublicKey;
  readonly dropId: bigint;
  readonly mint: PublicKey;
  readonly tokenProgram: PublicKey;
  readonly amountPerClaim: bigint;
  readonly claimLimit: number;
  readonly claimed: number;
  readonly opensAt: number;
  readonly expiresAt: number;
  readonly bufferPerClaim: bigint;
  readonly paused: boolean;
}

export function decodeDrop(data: Buffer): DropAccount | null {
  if (data.length < 8 + 32 + 8 + 32 + 32 + 8 + 4 + 4 + 8 + 8 + 8 + 2 || !data.subarray(0, 8).equals(DISC.dropAccount)) return null;
  const k = (o: number) => new PublicKey(data.subarray(o, o + 32));
  return {
    creator: k(8),
    dropId: data.readBigUInt64LE(40),
    mint: k(48),
    tokenProgram: k(80),
    amountPerClaim: data.readBigUInt64LE(112),
    claimLimit: data.readUInt32LE(120),
    claimed: data.readUInt32LE(124),
    opensAt: Number(data.readBigInt64LE(128)),
    expiresAt: Number(data.readBigInt64LE(136)),
    bufferPerClaim: data.readBigUInt64LE(144),
    paused: data[152] === 1,
  };
}

/** Whether `data` is a `ClaimRecord` (it exists: this wallet was paid by this drop). */
export const isClaimRecord = (data: Buffer): boolean => data.length >= 8 && data.subarray(0, 8).equals(DISC.claimRecordAccount);
