import {PublicKey} from "@solana/web3.js";
import type {NextRequest} from "next/server";
import {adminWallet, dropsContext, json} from "@/drops/http";
import {SPL_TOKEN, TOKEN_2022} from "@/drops/mint";
import {tokenImages} from "@/drops/token-images";
import {tokenInfo} from "@/drops/token-info";

/**
 * GET: admins only. The signed-in wallet's SOL and tokens, for the wizard's prize picker: each with
 * its balance, name, symbol, multiplier and picture, and whether a drop can use it (and if not, why).
 */
export async function GET(request: NextRequest): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  const wallet = adminWallet(request, ctx);
  if (wallet instanceof Response) return wallet;
  const conn = ctx.conn;
  if (conn === null) return json({error: "SOLANA_RPC_URL is not set on the server."}, 503);
  const owner = new PublicKey(wallet);
  try {
    const [lamports, spl, t22] = await Promise.all([
      conn.getBalance(owner, "confirmed"),
      conn.getParsedTokenAccountsByOwner(owner, {programId: SPL_TOKEN}, "confirmed"),
      conn.getParsedTokenAccountsByOwner(owner, {programId: TOKEN_2022}, "confirmed"),
    ]);
    const held = new Map<string, bigint>();
    for (const a of [...spl.value, ...t22.value]) {
      const info = (a.account.data as {parsed?: {info?: {mint?: string; tokenAmount?: {amount?: string}}}}).parsed?.info;
      if (!info?.mint || !info.tokenAmount?.amount) continue;
      const amt = BigInt(info.tokenAmount.amount);
      if (amt > 0n) held.set(info.mint, (held.get(info.mint) ?? 0n) + amt);
    }
    const mints = [...held.keys()].slice(0, 60);
    const images = await tokenImages(mints).catch(() => new Map<string, string | null>());
    const tokens = await Promise.all(
      mints.map(async (m) => {
        const r = await tokenInfo(conn, m).catch(() => ({ok: false as const, reason: "Couldn't be read."}));
        return r.ok
          ? {mint: m, balance: held.get(m)!.toString(), usable: true, reason: null, token: {...r.info, imageUrl: images.get(m) ?? null}}
          : {mint: m, balance: held.get(m)!.toString(), usable: false, reason: r.reason, token: null};
      }),
    );
    return json({wallet, lamports: String(lamports), tokens});
  } catch {
    return json({error: "Solana couldn't be read. Try again."}, 503);
  }
}
