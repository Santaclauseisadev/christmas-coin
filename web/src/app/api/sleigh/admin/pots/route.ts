import type {NextRequest} from "next/server";
import {quoteKeypair} from "@/drops/config";
import {adminWallet, dropsContext, json, liveChainReads, NOT_THIS_SITE, nowSecs, readJson, sameSite} from "@/drops/http";
import {loadSettings} from "@/drops/sleigh-flow";
import {solUsd} from "@/drops/price";
import {prepareSleighPots} from "@/drops/sleigh-pots";

/**
 * POST {startDate: "YYYY-MM-DD", days, solPerDay, holdMinimum}: admins only. Daily sleigh pots for
 * `days` days from `startDate` (UTC): one `create_sol_drop` each, at the settings' prize, with
 * claim limit = SOL per day / prize, co-signed by the quote key for the admin's wallet to sign and
 * send in order; then POST /api/drops/confirm {groupId} for each pot.
 */
export async function POST(request: NextRequest): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (!sameSite(request, ctx.origin)) return json({error: NOT_THIS_SITE}, 403);
  const wallet = adminWallet(request, ctx);
  if (wallet instanceof Response) return wallet;
  const quoteKey = quoteKeypair();
  if (quoteKey === null) return json({error: "XMAS_DROPS_QUOTE_KEY is not set on the server."}, 503);
  if (ctx.conn === null) return json({error: "SOLANA_RPC_URL is not set on the server."}, 503);
  const r = await prepareSleighPots(await readJson(request), {
    store: ctx.store,
    chain: liveChainReads(ctx.conn, ctx.program),
    creator: wallet,
    nowSecs: nowSecs(),
    program: ctx.program,
    quoteKey,
    coinMint: process.env.NEXT_PUBLIC_TOKEN_MINT?.trim() || null,
    settings: await loadSettings(ctx.store),
    solUsd: await solUsd(),
  }).catch((e: Error) => ({ok: false as const, status: 503, errors: [`Solana couldn't be read just now (${e.message}). Try again.`]}));
  return r.ok ? json(r.value) : json({error: r.errors.join(" "), errors: r.errors}, r.status);
}
