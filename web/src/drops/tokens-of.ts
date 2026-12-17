import type {Connection} from "@solana/web3.js";
import {tokenImages} from "./token-images";
import {tokenInfo, type TokenInfo} from "./token-info";

/** Name, symbol, decimals, multiplier and picture of the tokens on the page (a few dozen at most). */
export async function tokensOf(conn: Connection | null, mints: readonly string[]): Promise<Record<string, TokenInfo & {imageUrl: string | null}>> {
  const out: Record<string, TokenInfo & {imageUrl: string | null}> = {};
  if (conn === null) return out;
  const unique = [...new Set(mints)].slice(0, 60);
  const images = await tokenImages(unique).catch(() => new Map<string, string | null>());
  await Promise.all(
    unique.map(async (m) => {
      const r = await tokenInfo(conn, m).catch(() => null);
      if (r?.ok) out[m] = {...r.info, imageUrl: images.get(m) ?? null};
    }),
  );
  return out;
}
