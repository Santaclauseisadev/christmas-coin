import type {NextRequest} from "next/server";
import {dropsContext, json} from "@/drops/http";
import {holdFloorFor, minHoldUsd, usdPrice} from "@/drops/price";

/**
 * GET ?mint=: the holding needed to claim right now: $20 worth of the token at today's price, as a
 * raw amount (`minimum`), with the price used. `minimum` is null when no price can be read.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  const mint = request.nextUrl.searchParams.get("mint") ?? "";
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) return json({error: "Give a token mint."}, 400);
  const [floor, price] = await Promise.all([holdFloorFor(ctx.conn)(mint, "1"), usdPrice(mint)]);
  return Response.json({usd: minHoldUsd(), price, minimum: floor?.minimum ?? null}, {headers: {"cache-control": "public, max-age=30"}});
}
