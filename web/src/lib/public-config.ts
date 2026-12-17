/**
 * Settings the browser may see (NEXT_PUBLIC_*, built into the pages). Everything is optional: a
 * missing value shows a sensible default or hides the part of a page that needs it.
 */

export type Cluster = "devnet" | "mainnet-beta";

export const CLUSTER: Cluster = process.env.NEXT_PUBLIC_SOLANA_CLUSTER === "mainnet-beta" ? "mainnet-beta" : "devnet";

/** The Wallet Standard chain wallets are asked to sign for. */
export const WALLET_CHAIN = CLUSTER === "mainnet-beta" ? "solana:mainnet" : "solana:devnet";

export const SITE_URL = (process.env.NEXT_PUBLIC_SITE_URL ?? "").replace(/\/+$/, "");

/** The Christmas Coin mint, once launched; null before. */
export const TOKEN_MINT = (process.env.NEXT_PUBLIC_TOKEN_MINT ?? "").trim() || null;
export const TOKEN_SYMBOL = (process.env.NEXT_PUBLIC_TOKEN_SYMBOL ?? "").trim() || "XMAS";

/** The coin's pump.fun page, when the mint is known. */
export const PUMP_URL = TOKEN_MINT === null ? null : `https://pump.fun/coin/${TOKEN_MINT}`;

/** Web Push key for "ping me when it lands"; without it the opt-in is hidden. */
export const VAPID_PUBLIC_KEY = (process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ?? "").trim() || null;

export function explorerTx(signature: string): string {
  return `https://solscan.io/tx/${signature}${CLUSTER === "devnet" ? "?cluster=devnet" : ""}`;
}

export function explorerAccount(address: string): string {
  return `https://solscan.io/account/${address}${CLUSTER === "devnet" ? "?cluster=devnet" : ""}`;
}
