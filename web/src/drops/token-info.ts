/**
 * What a page shows about a drop's token: decimals, name and symbol, read from the chain (the mint,
 * then its Token-2022 metadata or its Metaplex metadata account), plus the transfer fee and the
 * Scaled UI Amount multiplier (tokenized stocks use it: a wallet shows raw × multiplier). Kept for
 * ten minutes per mint.
 */
import {PublicKey, type Connection} from "@solana/web3.js";
import {allowedDelegateMints} from "./config";
import {isNativeSol, mintExtensions, screenMint, uiMultiplier, type ScaledUi} from "./mint";

const METAPLEX = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
const TTL_MS = 10 * 60_000;
const TOKEN_METADATA_EXT = 19;

export interface TokenInfo {
  readonly mint: string;
  readonly decimals: number;
  readonly name: string | null;
  readonly symbol: string | null;
  /** Token-2022 transfer fee, if any (basis points, the higher rate). */
  readonly transferFeeBps: number;
  /** What one raw unit is shown as, in whole-token terms, beyond the decimals (1 for most tokens). */
  readonly uiMultiplier: number;
  /** The issuer holds a permanent delegate (allowed only for the team's listed mints). */
  readonly permanentDelegate: boolean;
}

export const SOL_INFO: TokenInfo = {mint: "11111111111111111111111111111111", decimals: 9, name: "Solana", symbol: "SOL", transferFeeBps: 0, uiMultiplier: 1, permanentDelegate: false};

function readBorshString(data: Buffer, o: number): {value: string; next: number} {
  const n = data.readUInt32LE(o);
  if (n > 1_000) throw new Error("string too long");
  return {value: data.subarray(o + 4, o + 4 + n).toString("utf8").replace(/\0+$/, "").trim(), next: o + 4 + n};
}

/** Name and symbol from a Token-2022 mint's own metadata extension. */
export function token2022NameSymbol(data: Buffer): {name: string; symbol: string} | null {
  const ext = mintExtensions(data).get(TOKEN_METADATA_EXT);
  if (ext === undefined) return null;
  try {
    const name = readBorshString(ext, 64);
    const symbol = readBorshString(ext, name.next);
    return {name: name.value, symbol: symbol.value};
  } catch {
    return null;
  }
}

/** Name and symbol from a Metaplex metadata account (key, update authority, mint, then the strings). */
export function metaplexNameSymbol(data: Buffer): {name: string; symbol: string} | null {
  try {
    const name = readBorshString(data, 1 + 32 + 32);
    const symbol = readBorshString(data, name.next);
    return {name: name.value, symbol: symbol.value};
  } catch {
    return null;
  }
}

const cache = new Map<string, {at: number; info: TokenInfo; scaled: ScaledUi | null}>();

/** The token's facts, or a reason it can't be used for a drop. */
export async function tokenInfo(conn: Connection, mint: string, nowMs = Date.now()): Promise<{ok: true; info: TokenInfo} | {ok: false; reason: string}> {
  if (isNativeSol(mint)) return {ok: true, info: SOL_INFO};
  const hit = cache.get(mint);
  // The multiplier is worked out afresh each time: a scheduled change takes effect on its own.
  if (hit !== undefined && nowMs - hit.at < TTL_MS) return {ok: true, info: {...hit.info, uiMultiplier: uiMultiplier(hit.scaled, Math.floor(nowMs / 1000))}};
  let address: PublicKey;
  try {
    address = new PublicKey(mint);
  } catch {
    return {ok: false, reason: "That is not a Solana address."};
  }
  const acct = await conn.getAccountInfo(address, "confirmed");
  if (acct === null) return {ok: false, reason: "No token mint at that address."};
  const data = Buffer.from(acct.data);
  const screened = screenMint(acct.owner, data, allowedDelegateMints().has(address.toBase58()));
  if (!screened.ok) return screened;
  let meta = token2022NameSymbol(data);
  if (meta === null) {
    const pda = PublicKey.findProgramAddressSync([Buffer.from("metadata"), METAPLEX.toBuffer(), address.toBuffer()], METAPLEX)[0];
    const m = await conn.getAccountInfo(pda, "confirmed").catch(() => null);
    meta = m === null ? null : metaplexNameSymbol(Buffer.from(m.data));
  }
  const info: TokenInfo = {
    mint: address.toBase58(),
    decimals: screened.mint.decimals,
    name: meta?.name || null,
    symbol: meta?.symbol || null,
    transferFeeBps: screened.mint.fee?.bps ?? 0,
    uiMultiplier: uiMultiplier(screened.mint.scaledUi, Math.floor(nowMs / 1000)),
    permanentDelegate: screened.mint.permanentDelegate,
  };
  cache.set(mint, {at: nowMs, info, scaled: screened.mint.scaledUi});
  if (cache.size > 5_000) cache.clear();
  return {ok: true, info};
}

