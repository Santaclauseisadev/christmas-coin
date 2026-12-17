/**
 * `xmas_drops` instructions and accounts, built by hand from the program's IDL
 * (`idl/xmas_drops.json`): discriminators are read from the IDL itself, and `test/drops-idl.test.ts`
 * checks every account list and argument layout against it.
 */
import {createHash} from "node:crypto";
import {PublicKey, SystemProgram, TransactionInstruction} from "@solana/web3.js";
import idl from "./idl/xmas_drops.json";
import {ATA_PROGRAM} from "./mint";

interface Idl {
  readonly instructions: readonly {readonly name: string; readonly discriminator: readonly number[]}[];
  readonly accounts: readonly {readonly name: string; readonly discriminator: readonly number[]}[];
}

const IDL = idl as unknown as Idl;

function ixDisc(name: string): Buffer {
  const found = IDL.instructions.find((i) => i.name === name);
  // Anchor's instruction discriminator is the first 8 bytes of sha256("global:<name>"); the IDL is
  // preferred, this only covers an IDL copied before an instruction was added.
  if (found === undefined) return createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);
  return Buffer.from(found.discriminator);
}

function accountDisc(name: string): Buffer {
  const found = IDL.accounts.find((a) => a.name === name);
  if (found === undefined) throw new Error(`xmas_drops IDL has no account ${name}`);
  return Buffer.from(found.discriminator);
}

export const DROPS_DISCRIMINATORS = {
  createDrop: ixDisc("create_drop"),
  createSolDrop: ixDisc("create_sol_drop"),
  pauseDrop: ixDisc("pause_drop"),
  endEarly: ixDisc("end_early"),
  closeDrop: ixDisc("close_drop"),
  closeSolDrop: ixDisc("close_sol_drop"),
  createNftDrop: ixDisc("create_nft_drop"),
  dropAccount: accountDisc("Drop"),
  configAccount: accountDisc("DropsConfig"),
};
const DISC = DROPS_DISCRIMINATORS;

const u64le = (n: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
};

export const dropsConfigAddress = (program: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("drops_config")], program)[0];
export const dropAddress = (program: PublicKey, creator: PublicKey, dropId: bigint) =>
  PublicKey.findProgramAddressSync([Buffer.from("drop"), creator.toBuffer(), u64le(dropId)], program)[0];
export const claimRecordAddress = (program: PublicKey, drop: PublicKey, wallet: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("claim"), drop.toBuffer(), wallet.toBuffer()], program)[0];
export const ataOf = (owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey) =>
  PublicKey.findProgramAddressSync([owner.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()], ATA_PROGRAM)[0];

export interface CreateDropParams {
  readonly dropId: bigint;
  readonly amountPerClaim: bigint;
  readonly claimLimit: number;
  readonly opensAt: number;
  readonly expiresAt: number;
  readonly deposit: bigint;
  /** Always 0 here: team drops pay no fee. */
  readonly feeLamports: bigint;
  readonly bufferPerClaim: bigint;
}

export function encodeCreateDropParams(p: CreateDropParams): Buffer {
  const b = Buffer.alloc(8 + 8 + 4 + 8 + 8 + 8 + 8 + 8);
  let o = 0;
  b.writeBigUInt64LE(p.dropId, o);
  o += 8;
  b.writeBigUInt64LE(p.amountPerClaim, o);
  o += 8;
  b.writeUInt32LE(p.claimLimit, o);
  o += 4;
  b.writeBigInt64LE(BigInt(p.opensAt), o);
  o += 8;
  b.writeBigInt64LE(BigInt(p.expiresAt), o);
  o += 8;
  b.writeBigUInt64LE(p.deposit, o);
  o += 8;
  b.writeBigUInt64LE(p.feeLamports, o);
  o += 8;
  b.writeBigUInt64LE(p.bufferPerClaim, o);
  return b;
}

const key = (pubkey: PublicKey, isWritable: boolean, isSigner = false) => ({pubkey, isWritable, isSigner});

/** A token drop: the deposit goes into a vault owned by the drop; the buffer sits on the drop. */
export function createDropInstruction(args: {
  program: PublicKey;
  creator: PublicKey;
  quoteAuthority: PublicKey;
  mint: PublicKey;
  tokenProgram: PublicKey;
  treasury: PublicKey;
  params: CreateDropParams;
}): TransactionInstruction {
  const {program, creator, mint, tokenProgram} = args;
  const drop = dropAddress(program, creator, args.params.dropId);
  return new TransactionInstruction({
    programId: program,
    keys: [
      key(creator, true, true),
      key(args.quoteAuthority, false, true),
      key(dropsConfigAddress(program), false),
      key(drop, true),
      key(mint, false),
      key(ataOf(creator, mint, tokenProgram), true),
      key(ataOf(drop, mint, tokenProgram), true),
      key(args.treasury, true),
      key(tokenProgram, false),
      key(ATA_PROGRAM, false),
      key(SystemProgram.programId, false),
    ],
    data: Buffer.concat([DISC.createDrop, encodeCreateDropParams(args.params)]),
  });
}

/** A drop that pays native SOL: the deposit and buffer sit on the drop itself (no vault). */
export function createSolDropInstruction(args: {program: PublicKey; creator: PublicKey; quoteAuthority: PublicKey; treasury: PublicKey; params: CreateDropParams}): TransactionInstruction {
  const {program, creator} = args;
  return new TransactionInstruction({
    programId: program,
    keys: [
      key(creator, true, true),
      key(args.quoteAuthority, false, true),
      key(dropsConfigAddress(program), false),
      key(dropAddress(program, creator, args.params.dropId), true),
      key(args.treasury, true),
      key(SystemProgram.programId, false),
    ],
    data: Buffer.concat([DISC.createSolDrop, encodeCreateDropParams(args.params)]),
  });
}

/** Closes a finished SOL drop: everything on it goes back to the creator. */
export function closeSolDropInstruction(args: {program: PublicKey; authority: PublicKey; creator: PublicKey; drop: PublicKey}): TransactionInstruction {
  return new TransactionInstruction({
    programId: args.program,
    keys: [key(args.authority, true, true), key(dropsConfigAddress(args.program), false), key(args.creator, true), key(args.drop, true)],
    data: DISC.closeSolDrop,
  });
}

/** Metaplex Core, which NFT drops mint with (the program's MPL_CORE). */
export const MPL_CORE = new PublicKey("CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d");

/** An NFT drop: the drop names the Core collection created just before it (one NFT per claim). */
export function createNftDropInstruction(args: {program: PublicKey; creator: PublicKey; quoteAuthority: PublicKey; treasury: PublicKey; collection: PublicKey; params: CreateDropParams}): TransactionInstruction {
  const {program, creator} = args;
  return new TransactionInstruction({
    programId: program,
    keys: [
      key(creator, true, true),
      key(args.quoteAuthority, false, true),
      key(dropsConfigAddress(program), false),
      key(dropAddress(program, creator, args.params.dropId), true),
      key(args.collection, false),
      key(args.treasury, true),
      key(SystemProgram.programId, false),
    ],
    data: Buffer.concat([DISC.createNftDrop, encodeCreateDropParams(args.params)]),
  });
}

const coreStr = (s: string) => {
  const b = Buffer.from(s, "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(b.length);
  return Buffer.concat([len, b]);
};
const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};

/**
 * Core's CreateCollectionV2 for an NFT drop: owned by the creator, with the drop's places as its
 * update delegates (the first as the plugin's authority, the rest as additional delegates; that is
 * what lets `payout_nft` add assets) and a MasterEdition of `maxSupply`. The collection's own
 * keypair must sign.
 */
export function createCollectionInstruction(args: {collection: PublicKey; creator: PublicKey; delegates: readonly PublicKey[]; maxSupply: number; name: string; uri: string}): TransactionInstruction {
  const [first, ...rest] = args.delegates;
  if (first === undefined) throw new Error("an NFT drop needs a place");
  const data = Buffer.concat([
    Buffer.from([21]),
    coreStr(args.name),
    coreStr(args.uri),
    Buffer.from([1]),
    u32(2),
    // UpdateDelegate { additional_delegates }, authority: Address(first place)
    Buffer.from([4]),
    u32(rest.length),
    ...rest.map((k) => k.toBuffer()),
    Buffer.from([1, 3]),
    first.toBuffer(),
    // MasterEdition { max_supply: Some, name: None, uri: None }, authority: None
    Buffer.from([10, 1]),
    u32(args.maxSupply),
    Buffer.from([0, 0, 0]),
    Buffer.from([0]), // external plugin adapters: None
  ]);
  return new TransactionInstruction({
    programId: MPL_CORE,
    keys: [
      {pubkey: args.collection, isWritable: true, isSigner: true},
      {pubkey: args.creator, isWritable: false, isSigner: false},
      {pubkey: args.creator, isWritable: true, isSigner: true},
      {pubkey: SystemProgram.programId, isWritable: false, isSigner: false},
    ],
    data,
  });
}

export function pauseDropInstruction(program: PublicKey, authority: PublicKey, drop: PublicKey, paused: boolean): TransactionInstruction {
  return new TransactionInstruction({
    programId: program,
    keys: [key(authority, false, true), key(dropsConfigAddress(program), false), key(drop, true)],
    data: Buffer.concat([DISC.pauseDrop, Buffer.from([paused ? 1 : 0])]),
  });
}

/** Brings the drop's end forward to an hour from now (the program's grace), so claims in flight are paid. */
export function endEarlyInstruction(program: PublicKey, creator: PublicKey, drop: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: program,
    keys: [key(creator, false, true), key(drop, true)],
    data: DISC.endEarly,
  });
}

/**
 * Once a token drop can no longer pay (past its end or out of claims): the tokens left go back to
 * the creator's token account, and the vault's rent, the drop's rent and any unused buffer to the
 * creator.
 */
export function closeDropInstruction(args: {program: PublicKey; authority: PublicKey; creator: PublicKey; drop: PublicKey; mint: PublicKey; tokenProgram: PublicKey}): TransactionInstruction {
  const {program, creator, drop, mint, tokenProgram} = args;
  return new TransactionInstruction({
    programId: program,
    keys: [
      key(args.authority, true, true),
      key(dropsConfigAddress(program), false),
      key(creator, true),
      key(drop, true),
      key(mint, true),
      key(ataOf(drop, mint, tokenProgram), true),
      key(ataOf(creator, mint, tokenProgram), true),
      key(tokenProgram, false),
      key(ATA_PROGRAM, false),
      key(SystemProgram.programId, false),
    ],
    data: DISC.closeDrop,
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
