import {PublicKey} from "@solana/web3.js";
import type {NextRequest} from "next/server";
import {claimerIp} from "@/drops/ip";
import {allowIp, dropsContext, json, TOO_MANY} from "@/drops/http";
import {isNativeSol} from "@/drops/mint";
import {ataOf} from "@/drops/program";
import {tokenImages} from "@/drops/token-images";
import {tokenInfo} from "@/drops/token-info";

/**
 * GET ?mint=&owner=: a token's decimals, name, symbol and display multiplier, and (with `owner`) how
 * much of it that wallet holds. Refuses mints a drop can't use (a transfer hook; a permanent
 * delegate unless the team listed the mint). `mint=SOL` (or the system program) is SOL.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (!allowIp("token", claimerIp(request.headers), 600)) return json({error: TOO_MANY}, 429);
  if (ctx.conn === null) return json({error: "SOLANA_RPC_URL is not set on the server."}, 503);
  const q = request.nextUrl.searchParams;
  const raw = (q.get("mint") ?? "").trim();
  const mint = raw === "SOL" ? "11111111111111111111111111111111" : raw;
  const r = await tokenInfo(ctx.conn, mint).catch(() => ({ok: false as const, reason: "Solana couldn't be read. Try again."}));
  if (!r.ok) return json({error: r.reason}, 400);
  const imageUrl = isNativeSol(mint) ? null : ((await tokenImages([r.info.mint]).catch(() => null))?.get(r.info.mint) ?? null);
  const owner = q.get("owner");
  if (owner === null) return Response.json({token: {...r.info, imageUrl}, balance: null}, {headers: {"cache-control": "public, max-age=300"}});
  let balance = "0";
  try {
    const who = new PublicKey(owner);
    if (isNativeSol(r.info.mint)) balance = String(await ctx.conn.getBalance(who, "confirmed"));
    else {
      const acct = await ctx.conn.getAccountInfo(new PublicKey(r.info.mint), "confirmed");
      balance = (await ctx.conn.getTokenAccountBalance(ataOf(who, new PublicKey(r.info.mint), acct!.owner), "confirmed")).value.amount;
    }
  } catch {
    balance = "0";
  }
  return json({token: {...r.info, imageUrl}, balance});
}
