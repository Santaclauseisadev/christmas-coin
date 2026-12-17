/**
 * Pictures for tokens (the admin's token picker and the drop list), best effort:
 *
 *   1. the RPC's DAS API when it has one (Helius and similar): any SPL token's metadata image;
 *   2. Jupiter's token list, which has logos for most traded tokens on mainnet.
 *
 * A token with no picture anywhere is shown without one. Only https images are passed on.
 */
import {solanaRpcUrl} from "./config";

/** An https image URL as given, or an ipfs:// one through a public gateway; null otherwise. */
export function imageUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  if (t.startsWith("ipfs://")) return `https://ipfs.io/ipfs/${t.slice(7).replace(/^ipfs\//, "")}`;
  try {
    const u = new URL(t);
    return u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

async function dasImages(mints: readonly string[], rpc: string | null): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (rpc === null || !/helius/i.test(rpc) || mints.length === 0) return out;
  try {
    const r = await fetch(rpc, {
      method: "POST",
      headers: {"content-type": "application/json"},
      body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "getAssetBatch", params: {ids: mints.slice(0, 100)}}),
      signal: AbortSignal.timeout(8_000),
    });
    const b = (await r.json()) as {result?: ({id: string; content?: {links?: {image?: string}; files?: {uri?: string; cdn_uri?: string}[]}} | null)[]};
    for (const a of b.result ?? []) {
      const u = imageUrl(a?.content?.links?.image ?? a?.content?.files?.[0]?.cdn_uri ?? a?.content?.files?.[0]?.uri);
      if (a !== null && u !== null) out.set(a.id, u);
    }
  } catch {
    // None this time.
  }
  return out;
}

async function jupiterImages(mints: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (mints.length === 0) return out;
  try {
    const r = await fetch(`https://lite-api.jup.ag/tokens/v2/search?query=${mints.slice(0, 100).join(",")}`, {headers: {accept: "application/json"}, signal: AbortSignal.timeout(8_000)});
    const list = (await r.json()) as {id?: string; icon?: string | null}[];
    for (const t of Array.isArray(list) ? list : []) {
      const u = imageUrl(t.icon);
      if (t.id && u !== null) out.set(t.id, u);
    }
  } catch {
    // None this time.
  }
  return out;
}

const cache = new Map<string, {at: number; url: string | null}>();
const TTL_MS = 6 * 3_600_000;

/** A picture per mint (null when none was found), cached for a few hours. */
export async function tokenImages(mints: readonly string[], nowMs = Date.now()): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const missing: string[] = [];
  for (const m of new Set(mints)) {
    const hit = cache.get(m);
    if (hit !== undefined && nowMs - hit.at < TTL_MS) out.set(m, hit.url);
    else missing.push(m);
  }
  if (missing.length > 0) {
    const found = await dasImages(missing, solanaRpcUrl());
    for (const [m, u] of await jupiterImages(missing.filter((m) => !found.has(m)))) found.set(m, u);
    for (const m of missing) {
      const url = found.get(m) ?? null;
      out.set(m, url);
      cache.set(m, {at: nowMs, url});
    }
    if (cache.size > 10_000) cache.clear();
  }
  return out;
}
