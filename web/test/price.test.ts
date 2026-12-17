import {afterEach, describe, expect, it} from "vitest";
import {minHoldUsd, testPrice, usdPrice, usdToRaw, withHoldFloor} from "@/drops/price";

const COIN = "Coin111111111111111111111111111111111111111";

describe("the $20 holding rule", () => {
  afterEach(() => {
    delete process.env.XMAS_TEST_PRICE_USD;
  });

  it("turns dollars into raw token units, rounding up", () => {
    expect(usdToRaw(20, 0.0001, 6)).toBe(200_000_000_000n); // 200,000 tokens
    expect(usdToRaw(20, 3, 6)).toBe(6_666_667n); // 6.666667 tokens
    expect(usdToRaw(20, 150, 9)).toBe(133_334_000n);
  });

  it("defaults to $20 and only takes a test price off mainnet", () => {
    expect(minHoldUsd({})).toBe(20);
    expect(minHoldUsd({XMAS_MIN_HOLD_USD: "35"})).toBe(35);
    expect(testPrice({XMAS_TEST_PRICE_USD: "0.001", NEXT_PUBLIC_SOLANA_CLUSTER: "devnet"})).toBe(0.001);
    expect(testPrice({XMAS_TEST_PRICE_USD: "0.001", NEXT_PUBLIC_SOLANA_CLUSTER: "mainnet-beta"})).toBeNull();
  });

  it("caches a price for a minute and falls back to a reading up to 10 minutes old", async () => {
    const mint = "Cache" + Math.random();
    let calls = 0;
    let answer: number | null = 2;
    const source = async () => {
      calls++;
      return answer;
    };
    expect(await usdPrice(mint, source, 0)).toBe(2);
    expect(await usdPrice(mint, source, 30_000)).toBe(2);
    expect(calls).toBe(1);
    answer = null;
    expect(await usdPrice(mint, source, 5 * 60_000)).toBe(2);
    expect(await usdPrice(mint, source, 11 * 60_000)).toBeNull();
  });

  it("raises the minimum to the floor, keeps a higher stored one, and reports no price", async () => {
    const c = {hold: {mint: COIN, minimum: "1", mode: "claim" as const}, xOnly: false, allowlist: false};
    expect(await withHoldFloor(c, async () => ({minimum: "500", usd: 20}))).toEqual({ok: true, conditions: {...c, hold: {...c.hold, minimum: "500", minUsd: 20}}, required: "500"});
    expect(await withHoldFloor(c, async () => null)).toEqual({ok: false});
    expect(await withHoldFloor({...c, hold: null}, async () => null)).toMatchObject({ok: true, required: null});
    expect(await withHoldFloor(c, undefined)).toMatchObject({ok: true, required: "1"});
  });
});
