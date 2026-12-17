// @vitest-environment node
/** Mint screening: which tokens a drop may hold, the gross deposit, and the per-claim buffer. */
import {describe, expect, it} from "vitest";
import {PublicKey} from "@solana/web3.js";
import {BUFFER_PER_CLAIM_DEFAULT, EXT, SPL_TOKEN, TOKEN_2022, bufferPerClaim, claimerAtaSize, grossDeposit, rentExempt, screenMint, transferFeeOn, uiMultiplier} from "@/drops/mint";
import {metaplexNameSymbol, token2022NameSymbol} from "@/drops/token-info";

function mintData(extensions: [number, Buffer][] = [], decimals = 6): Buffer {
  const base = Buffer.alloc(82);
  base[44] = decimals;
  base[45] = 1;
  if (extensions.length === 0) return base;
  const tlv = extensions.map(([t, v]) => {
    const h = Buffer.alloc(4);
    h.writeUInt16LE(t, 0);
    h.writeUInt16LE(v.length, 2);
    return Buffer.concat([h, v]);
  });
  return Buffer.concat([base, Buffer.alloc(165 - 82), Buffer.from([1]), ...tlv]);
}

function feeConfig(olderBps: number, newerBps: number, max = 10n ** 18n): Buffer {
  const b = Buffer.alloc(108);
  b.writeBigUInt64LE(max, 80);
  b.writeUInt16LE(olderBps, 88);
  b.writeBigUInt64LE(max, 98);
  b.writeUInt16LE(newerBps, 106);
  return b;
}

describe("screenMint", () => {
  it("accepts a classic SPL token", () => {
    const s = screenMint(SPL_TOKEN, mintData([], 9));
    expect(s.ok && s.mint.tokenProgram.equals(SPL_TOKEN) && s.mint.decimals === 9 && s.mint.fee === null).toBe(true);
  });

  it("accepts Token-2022 with a transfer fee and reads the higher rate", () => {
    const s = screenMint(TOKEN_2022, mintData([[EXT.transferFeeConfig, feeConfig(100, 300, 5_000n)], [19, Buffer.alloc(40)]]));
    expect(s.ok).toBe(true);
    if (s.ok) expect(s.mint.fee).toEqual({bps: 300, maxFee: 5_000n});
  });

  it("refuses a transfer hook, even with no hook program set yet", () => {
    const s = screenMint(TOKEN_2022, mintData([[EXT.transferHook, Buffer.alloc(64)]]));
    expect(!s.ok && s.reason).toMatch(/transfer hook/);
  });

  it("refuses a permanent delegate, but not an empty delegate slot", () => {
    const bad = screenMint(TOKEN_2022, mintData([[EXT.permanentDelegate, Buffer.alloc(32, 9)]]));
    expect(!bad.ok && bad.reason).toMatch(/permanent delegate/);
    expect(screenMint(TOKEN_2022, mintData([[EXT.permanentDelegate, Buffer.alloc(32)]])).ok).toBe(true);
  });

  it("allows a permanent delegate only for a mint the team listed (tokenized stocks)", () => {
    const data = mintData([[EXT.permanentDelegate, Buffer.alloc(32, 9)]]);
    expect(screenMint(TOKEN_2022, data, false).ok).toBe(false);
    const ok = screenMint(TOKEN_2022, data, true);
    expect(ok.ok && ok.mint.permanentDelegate).toBe(true);
    // The allow-list never lets a transfer hook through.
    expect(screenMint(TOKEN_2022, mintData([[EXT.permanentDelegate, Buffer.alloc(32, 9)], [EXT.transferHook, Buffer.alloc(64)]]), true).ok).toBe(false);
  });

  it("reads the Scaled UI Amount multiplier, switching at its scheduled time", () => {
    const ext = Buffer.alloc(56);
    ext.writeDoubleLE(1.5, 32);
    ext.writeBigInt64LE(2_000n, 40);
    ext.writeDoubleLE(3, 48);
    const s = screenMint(TOKEN_2022, mintData([[EXT.scaledUiAmount, ext]]));
    expect(s.ok).toBe(true);
    if (!s.ok) return;
    expect(uiMultiplier(s.mint.scaledUi, 1_999)).toBe(1.5);
    expect(uiMultiplier(s.mint.scaledUi, 2_000)).toBe(3);
    expect(uiMultiplier(null, 0)).toBe(1);
  });

  it("refuses non-transferable tokens, frozen-by-default tokens, and non-mints", () => {
    expect(screenMint(TOKEN_2022, mintData([[EXT.nonTransferable, Buffer.alloc(0)]])).ok).toBe(false);
    expect(screenMint(TOKEN_2022, mintData([[EXT.defaultAccountState, Buffer.from([2])]])).ok).toBe(false);
    expect(screenMint(new PublicKey("11111111111111111111111111111111"), mintData()).ok).toBe(false);
    expect(screenMint(SPL_TOKEN, Buffer.alloc(82)).ok).toBe(false); // not initialised
  });
});

describe("grossDeposit", () => {
  it("is the amount itself without a fee", () => {
    expect(grossDeposit(1_000n, null)).toBe(1_000n);
  });

  it("is the smallest deposit that leaves the needed amount after the fee", () => {
    for (const bps of [1, 50, 100, 333, 1_000, 5_000]) {
      for (const needed of [1n, 999n, 1_000_000n, 123_456_789n]) {
        const fee = {bps, maxFee: 10n ** 18n};
        const d = grossDeposit(needed, fee);
        expect(d - transferFeeOn(d, fee)).toBeGreaterThanOrEqual(needed);
        expect(d - 1n - transferFeeOn(d - 1n, fee)).toBeLessThan(needed);
      }
    }
  });

  it("uses the fee cap when it binds", () => {
    expect(grossDeposit(1_000_000n, {bps: 1_000, maxFee: 50n})).toBe(1_000_050n);
  });
});

describe("bufferPerClaim", () => {
  it("is the plan's 0.004 SOL and covers the claimer's account, the claim record and the fee", () => {
    const spl = screenMint(SPL_TOKEN, mintData());
    const t22 = screenMint(TOKEN_2022, mintData([[EXT.transferFeeConfig, feeConfig(100, 100)], [EXT.pausable, Buffer.alloc(33)]]));
    if (!spl.ok || !t22.ok) throw new Error("fixtures");
    for (const m of [spl.mint, t22.mint]) {
      const needed = rentExempt(claimerAtaSize(m)) + rentExempt(81) + 5_000n;
      expect(bufferPerClaim(m)).toBe(BUFFER_PER_CLAIM_DEFAULT);
      expect(bufferPerClaim(m)).toBeGreaterThanOrEqual(needed);
    }
    // Rent today: 165 bytes is 2,039,280 lamports; the claim record 1,454,640.
    expect(rentExempt(165)).toBe(2_039_280n);
    expect(rentExempt(81)).toBe(1_454_640n);
    expect(claimerAtaSize(t22.mint)).toBe(165 + 1 + 4 + 12 + 4);
  });
});

describe("token names", () => {
  const str = (t: string) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(Buffer.byteLength(t));
    return Buffer.concat([b, Buffer.from(t)]);
  };
  it("reads a Token-2022 metadata extension and a Metaplex account", () => {
    const ext = Buffer.concat([Buffer.alloc(64), str("Christmas Coin"), str("XMAS"), str("https://x")]);
    expect(token2022NameSymbol(mintData([[19, ext]]))).toEqual({name: "Christmas Coin", symbol: "XMAS"});
    const meta = Buffer.concat([Buffer.from([4]), Buffer.alloc(64), str("Gift\0\0\0"), str("GFT")]);
    expect(metaplexNameSymbol(meta)).toEqual({name: "Gift", symbol: "GFT"});
  });
});
