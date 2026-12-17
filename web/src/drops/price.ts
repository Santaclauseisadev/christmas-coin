/**
 * The $20 holding rule: to claim any drop, a wallet must hold at least $20 worth of the drop's hold
 * token (Christmas Coin) at the moment it claims. The dollar figure becomes a token amount at the
 * current price, and that amount is saved on the claim: the payout worker re-checks the same token
 * amount, so a small price dip between claiming and payout never costs anyone their prize.
 *
 * Prices come from Jupiter's public price API, cached for a minute. If no price can be read (and no
 * reading from the last 10 minutes is cached), claims wait rather than pass. On devnet, where the
 * test coin has no market, XMAS_TEST_PRICE_USD stands in for the price.
 *
 * The drop's own stored minimum still applies when it is higher than the $20 floor.
 */
import type {Connection} from "@solana/web3.js";
import type {PublicConditions} from "./conditions";
import {tokenInfo} from "./token-info";

const PRICE_API = "https://lite-api.jup.ag/price/v3";
const FRESH_MS = 60_000;
const STALE_MS = 10 * 60_000;

/** The minimum holding in US dollars (XMAS_MIN_HOLD_USD, default 20). */
export function minHoldUsd(env: Readonly<Record<string, string | undefined>> = process.env): number {
  const v = Number(env.XMAS_MIN_HOLD_USD);
  return Number.isFinite(v) && v > 0 ? v : 20;
}

/** The devnet stand-in price, when set and the site is on devnet. */
export function testPrice(env: Readonly<Record<string, string | undefined>> = process.env): number | null {
  if (env.NEXT_PUBLIC_SOLANA_CLUSTER === "mainnet-beta") return null;
  const v = Number(env.XMAS_TEST_PRICE_USD);
  return Number.isFinite(v) && v > 0 ? v : null;
}

const cache = new Map<string, {price: number; at: number}>();

export type PriceSource = (mint: string) => Promise<number | null>;

/** Jupiter's USD price for a token, or null. */
export const jupiterPrice: PriceSource = async (mint) => {
  const r = await fetch(`${PRICE_API}?ids=${mint}`, {signal: AbortSignal.timeout(4_000)}).catch(() => null);
  if (r === null || !r.ok) return null;
  const b = (await r.json().catch(() => null)) as Record<string, {usdPrice?: number} | undefined> | null;
  const p = b?.[mint]?.usdPrice;
  return typeof p === "number" && Number.isFinite(p) && p > 0 ? p : null;
};

/** The token's USD price now (cached a minute; a reading up to 10 minutes old if the API fails). */
export async function usdPrice(mint: string, source: PriceSource = jupiterPrice, nowMs = Date.now()): Promise<number | null> {
  const test = testPrice();
  if (test !== null) return test;
  return marketPrice(mint, source, nowMs);
}

/** Wrapped SOL's mint: Jupiter prices native SOL under it. */
export const WSOL_MINT = "So11111111111111111111111111111111111111112";

/** SOL's real USD price (never the devnet test price, which stands in for the coin only). */
export const solUsd = (source: PriceSource = jupiterPrice, nowMs = Date.now()) => marketPrice(WSOL_MINT, source, nowMs);

async function marketPrice(mint: string, source: PriceSource, nowMs: number): Promise<number | null> {
  const hit = cache.get(mint);
  if (hit && nowMs - hit.at < FRESH_MS) return hit.price;
  const p = await source(mint).catch(() => null);
  if (p !== null) {
    cache.set(mint, {price: p, at: nowMs});
    return p;
  }
  return hit && nowMs - hit.at < STALE_MS ? hit.price : null;
}

/** Raw units worth `usd` at `price` dollars per whole token, rounded up. */
export function usdToRaw(usd: number, price: number, decimals: number): bigint {
  const whole = usd / price;
  // Work in whole tokens with 6 decimals of precision, then scale to the token's decimals.
  const micro = BigInt(Math.ceil(whole * 1e6));
  const scale = 10n ** BigInt(decimals);
  return (micro * scale + 999_999n) / 1_000_000n;
}

/** The holding a claim needs: the stored minimum or $20 worth, whichever is more. Null: no price. */
export type HoldFloor = (mint: string, storedMinimum: string) => Promise<{minimum: string; usd: number} | null>;

export function holdFloorFor(conn: Connection | null, source: PriceSource = jupiterPrice): HoldFloor {
  return async (mint, stored) => {
    if (conn === null) return null;
    const [price, info] = await Promise.all([usdPrice(mint, source), tokenInfo(conn, mint).catch(() => null)]);
    if (price === null || !info?.ok) return null;
    const usd = minHoldUsd();
    const floor = usdToRaw(usd, price, info.info.decimals);
    const s = BigInt(stored);
    return {minimum: (floor > s ? floor : s).toString(), usd};
  };
}

/**
 * The conditions with the hold minimum raised to the $20 floor. `required` is the raw amount to save
 * on the claim (null without a hold condition). Without a floor function the stored rule stands.
 */
export async function withHoldFloor(c: PublicConditions, floor: HoldFloor | undefined): Promise<{ok: true; conditions: PublicConditions; required: string | null} | {ok: false}> {
  if (c.hold === null) return {ok: true, conditions: c, required: null};
  if (floor === undefined) return {ok: true, conditions: c, required: c.hold.minimum};
  const f = await floor(c.hold.mint, c.hold.minimum).catch(() => null);
  if (f === null) return {ok: false};
  return {ok: true, conditions: {...c, hold: {...c.hold, minimum: f.minimum, minUsd: f.usd}}, required: f.minimum};
}

export const NO_PRICE = "The Christmas Coin price couldn't be read just now, so the $20 holding minimum can't be checked. Try again in a minute.";
