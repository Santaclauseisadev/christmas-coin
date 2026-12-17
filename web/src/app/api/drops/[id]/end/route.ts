import type {NextRequest} from "next/server";
import {adminDrop, dropsContext, fundedBy, json, NOT_THIS_SITE, nowSecs, sameSite} from "@/drops/http";
import {endEarlyTransaction} from "@/drops/lifecycle";
import {placeRows} from "@/drops/store";

/**
 * POST: the `end_early` transaction for the funding wallet. The program moves the end to an hour
 * from now (claims already queued are still paid); after it lands, `/sync` records the new end.
 */
export async function POST(request: NextRequest, {params}: {params: Promise<{id: string}>}): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (!sameSite(request, ctx.origin)) return json({error: NOT_THIS_SITE}, 403);
  const own = await adminDrop(request, ctx, (await params).id);
  if (own instanceof Response) return own;
  const notFunder = fundedBy(own.drop, own.wallet);
  if (notFunder !== null) return notFunder;
  const drop = own.drop;
  if (drop.status !== "active" && drop.status !== "paused") return json({error: "This drop isn't live."}, 409);
  if (ctx.conn === null) return json({error: "SOLANA_RPC_URL is not set on the server."}, 503);
  // Every prize at the place ends together.
  const rows = (await placeRows(ctx.store, drop)).filter((r) => (r.status === "active" || r.status === "paused") && r.expiresAt > nowSecs() + 3_600);
  if (rows.length === 0) return json({error: "This drop already ends within the hour."}, 409);
  return json({transaction: await endEarlyTransaction(ctx.conn, ctx.program, rows)});
}
