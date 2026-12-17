// @vitest-environment node
/**
 * The hand-built `xmas_drops` instructions and account decoders against the program's IDL
 * (`src/drops/idl/xmas_drops.json`, from `anchor build`): discriminators, account order and flags,
 * fixed addresses, and the argument bytes re-encoded from the IDL's own field list.
 */
import {describe, expect, it} from "vitest";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {Keypair, PublicKey} from "@solana/web3.js";
import {DROPS_DISCRIMINATORS, closeDropInstruction, closeSolDropInstruction, createDropInstruction, createNftDropInstruction, createSolDropInstruction, endEarlyInstruction, decodeDrop, decodeDropsConfig, dropAddress, dropsConfigAddress, pauseDropInstruction} from "@/drops/program";
import {SPL_TOKEN} from "@/drops/mint";

interface IdlIx {
  name: string;
  discriminator: number[];
  accounts: {name: string; writable?: boolean; signer?: boolean; address?: string}[];
  args: {name: string; type: unknown}[];
}
interface IdlType {
  name: string;
  type: {kind: string; fields: {name: string; type: string}[]};
}
const idl = JSON.parse(readFileSync(join(__dirname, "..", "src", "drops", "idl", "xmas_drops.json"), "utf8")) as {
  address: string;
  instructions: IdlIx[];
  accounts: {name: string; discriminator: number[]}[];
  types: IdlType[];
};
const ix = (name: string) => idl.instructions.find((i) => i.name === name)!;
const type = (name: string) => idl.types.find((t) => t.name === name)!;
// Any program id will do: the shapes don't depend on it, and the real one comes from the environment.
const PROGRAM = Keypair.generate().publicKey;

function encode(fields: {name: string; type: string}[], values: Record<string, bigint | number | boolean | PublicKey>): Buffer {
  return Buffer.concat(
    fields.map(({name, type: t}) => {
      const v = values[name];
      if (v === undefined) throw new Error(`no value for ${name}`);
      if (t === "u64") {
        const b = Buffer.alloc(8);
        b.writeBigUInt64LE(BigInt(v as bigint));
        return b;
      }
      if (t === "i64") {
        const b = Buffer.alloc(8);
        b.writeBigInt64LE(BigInt(v as number));
        return b;
      }
      if (t === "u32") {
        const b = Buffer.alloc(4);
        b.writeUInt32LE(Number(v));
        return b;
      }
      if (t === "bool") return Buffer.from([v ? 1 : 0]);
      if (t === "u8") return Buffer.from([Number(v)]);
      if (t === "pubkey") return (v as PublicKey).toBuffer();
      throw new Error(`type ${t}`);
    }),
  );
}

function sameShape(built: {keys: {isSigner: boolean; isWritable: boolean; pubkey: PublicKey}[]}, spec: IdlIx) {
  expect(built.keys.map((k) => [k.isSigner, k.isWritable])).toEqual(spec.accounts.map((a) => [a.signer === true, a.writable === true]));
  spec.accounts.forEach((a, i) => {
    if (a.address) expect(built.keys[i]!.pubkey.toBase58(), a.name).toBe(a.address);
  });
}

describe("xmas_drops IDL", () => {
  it("is the xmas_drops program, with the NFT drop instructions", () => {
    expect((idl as unknown as {metadata?: {name?: string}}).metadata?.name).toBe("xmas_drops");
    expect(idl.instructions.map((i) => i.name)).toEqual(expect.arrayContaining(["create_nft_drop", "payout_nft"]));
  });

  it("create_nft_drop matches: discriminator, accounts, and CreateDropParams bytes", () => {
    const creator = Keypair.generate().publicKey;
    const collection = Keypair.generate().publicKey;
    const params = {drop_id: 78n, amount_per_claim: 1n, claim_limit: 50, opens_at: 1_750_000_000, expires_at: 1_750_100_000, deposit: 0n, fee_lamports: 0n, buffer_per_claim: 5_000_000n};
    const built = createNftDropInstruction({
      program: PROGRAM,
      creator,
      quoteAuthority: Keypair.generate().publicKey,
      treasury: Keypair.generate().publicKey,
      collection,
      params: {dropId: 78n, amountPerClaim: 1n, claimLimit: 50, opensAt: 1_750_000_000, expiresAt: 1_750_100_000, deposit: 0n, feeLamports: 0n, bufferPerClaim: 5_000_000n},
    });
    const spec = ix("create_nft_drop");
    sameShape(built, spec);
    expect([...DROPS_DISCRIMINATORS.createNftDrop]).toEqual(spec.discriminator);
    expect(built.data.subarray(8).equals(encode(type("CreateDropParams").type.fields, params))).toBe(true);
    expect(built.keys[3]!.pubkey.equals(dropAddress(PROGRAM, creator, 78n))).toBe(true);
    expect(built.keys[4]!.pubkey.equals(collection)).toBe(true);
  });

  it("create_drop matches: discriminator, accounts, and CreateDropParams bytes", () => {
    const creator = Keypair.generate().publicKey;
    const params = {drop_id: 77n, amount_per_claim: 5_000_000n, claim_limit: 200, opens_at: 1_750_000_000, expires_at: 1_750_100_000, deposit: 1_000_000_000n, fee_lamports: 0n, buffer_per_claim: 4_000_000n};
    const built = createDropInstruction({
      program: PROGRAM,
      creator,
      quoteAuthority: Keypair.generate().publicKey,
      mint: Keypair.generate().publicKey,
      tokenProgram: SPL_TOKEN,
      treasury: Keypair.generate().publicKey,
      params: {dropId: 77n, amountPerClaim: 5_000_000n, claimLimit: 200, opensAt: 1_750_000_000, expiresAt: 1_750_100_000, deposit: 1_000_000_000n, feeLamports: 0n, bufferPerClaim: 4_000_000n},
    });
    const spec = ix("create_drop");
    sameShape(built, spec);
    expect([...built.data.subarray(0, 8)]).toEqual(spec.discriminator);
    expect(built.data.subarray(8).equals(encode(type("CreateDropParams").type.fields, params))).toBe(true);
    expect(built.keys[3]!.pubkey.equals(dropAddress(PROGRAM, creator, 77n))).toBe(true);
    expect(built.keys[2]!.pubkey.equals(dropsConfigAddress(PROGRAM))).toBe(true);
  });

  it("pause_drop matches", () => {
    const built = pauseDropInstruction(PROGRAM, Keypair.generate().publicKey, Keypair.generate().publicKey, true);
    const spec = ix("pause_drop");
    sameShape(built, spec);
    expect([...built.data]).toEqual([...spec.discriminator, 1]);
  });

  it("end_early matches", () => {
    const built = endEarlyInstruction(PROGRAM, Keypair.generate().publicKey, Keypair.generate().publicKey);
    const spec = ix("end_early");
    sameShape(built, spec);
    expect([...built.data]).toEqual(spec.discriminator);
  });

  it("close_drop matches", () => {
    const creator = Keypair.generate().publicKey;
    const built = closeDropInstruction({program: PROGRAM, authority: creator, creator, drop: Keypair.generate().publicKey, mint: Keypair.generate().publicKey, tokenProgram: SPL_TOKEN});
    const spec = ix("close_drop");
    sameShape(built, spec);
    expect([...built.data]).toEqual(spec.discriminator);
  });

  it("create_sol_drop and close_sol_drop match", () => {
    const creator = Keypair.generate().publicKey;
    const params = {drop_id: 78n, amount_per_claim: 10_000_000n, claim_limit: 50, opens_at: 1_750_000_000, expires_at: 1_750_100_000, deposit: 0n, fee_lamports: 0n, buffer_per_claim: 1_500_000n};
    const built = createSolDropInstruction({
      program: PROGRAM,
      creator,
      quoteAuthority: Keypair.generate().publicKey,
      treasury: Keypair.generate().publicKey,
      params: {dropId: 78n, amountPerClaim: 10_000_000n, claimLimit: 50, opensAt: 1_750_000_000, expiresAt: 1_750_100_000, deposit: 0n, feeLamports: 0n, bufferPerClaim: 1_500_000n},
    });
    const spec = ix("create_sol_drop");
    sameShape(built, spec);
    expect([...built.data.subarray(0, 8)]).toEqual(spec.discriminator);
    expect(built.data.subarray(8).equals(encode(type("CreateDropParams").type.fields, params))).toBe(true);
    expect(built.keys[3]!.pubkey.equals(dropAddress(PROGRAM, creator, 78n))).toBe(true);
    const close = closeSolDropInstruction({program: PROGRAM, authority: creator, creator, drop: Keypair.generate().publicKey});
    sameShape(close, ix("close_sol_drop"));
    expect([...close.data]).toEqual(ix("close_sol_drop").discriminator);
  });

  it("account discriminators and layouts match", () => {
    expect([...DROPS_DISCRIMINATORS.dropAccount]).toEqual(idl.accounts.find((a) => a.name === "Drop")!.discriminator);
    expect([...DROPS_DISCRIMINATORS.configAccount]).toEqual(idl.accounts.find((a) => a.name === "DropsConfig")!.discriminator);
    const keys = Array.from({length: 4}, () => Keypair.generate().publicKey);
    const drop = {creator: keys[0]!, drop_id: 9n, mint: keys[1]!, token_program: keys[2]!, amount_per_claim: 5n, claim_limit: 10, claimed: 3, opens_at: 100, expires_at: 200, buffer_per_claim: 4_000_000n, paused: true, bump: 254};
    const data = Buffer.concat([DROPS_DISCRIMINATORS.dropAccount, encode(type("Drop").type.fields, drop)]);
    expect(decodeDrop(data)).toEqual({creator: keys[0], dropId: 9n, mint: keys[1], tokenProgram: keys[2], amountPerClaim: 5n, claimLimit: 10, claimed: 3, opensAt: 100, expiresAt: 200, bufferPerClaim: 4_000_000n, paused: true});
    const config = {admin: keys[0]!, payout_authority: keys[1]!, quote_authority: keys[2]!, treasury: keys[3]!, paused: false, bump: 255};
    const cdata = Buffer.concat([DROPS_DISCRIMINATORS.configAccount, encode(type("DropsConfig").type.fields, config)]);
    expect(decodeDropsConfig(cdata)).toEqual({admin: keys[0], payoutAuthority: keys[1], quoteAuthority: keys[2], treasury: keys[3], paused: false});
    expect(decodeDrop(cdata)).toBeNull();
  });
});
