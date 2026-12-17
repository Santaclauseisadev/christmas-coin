import type {NextRequest} from "next/server";
import {distanceM, validLatLng} from "@/drops/geo";
import {dropsContext, json, nowSecs} from "@/drops/http";
import {tokensOf} from "@/drops/tokens-of";
import type {DropRow, DropsStore} from "@/drops/store";
import {onePerPlace, publicPlace} from "@/drops/view";

/** Each place once (its lead row), with every prize's claims left added up. */
async function withCounts(store: DropsStore, rows: readonly DropRow[]) {
  return Promise.all(onePerPlace(rows).map((d) => publicPlace(store, d)));
}

/**
 * GET: every live drop, for the globe (drop places are public: they are meant to be found).
 * GET ?lat=&lng=&km=: live drops near a point (default 50 km, at most 500), nearest first. The
 * point is used for this answer only: nothing about people who browse is stored.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  const q = request.nextUrl.searchParams;
  const live = await ctx.store.liveDrops(nowSecs());
  if (q.get("lat") === null && q.get("lng") === null) {
    const drops = await withCounts(ctx.store, [...live].sort((a, b) => a.expiresAt - b.expiresAt).slice(0, 2_000));
    return Response.json({drops, tokens: await tokensOf(ctx.conn, drops.flatMap((d) => [d.mint, ...(d.prizes ?? []).map((p) => p.mint)]))}, {headers: {"cache-control": "public, max-age=30"}});
  }
  const lat = Number(q.get("lat"));
  const lng = Number(q.get("lng"));
  if (!validLatLng(lat, lng)) return json({error: "Give lat and lng."}, 400);
  const km = Math.min(Math.max(Number(q.get("km") ?? 50) || 50, 1), 500);
  const near = onePerPlace(live)
    .map((d) => ({d, m: distanceM({lat, lng}, d)}))
    .filter((x) => x.m <= km * 1000)
    .sort((a, b) => a.m - b.m)
    .slice(0, 200);
  const drops = await Promise.all(near.map(async ({d, m}) => ({...(await publicPlace(ctx.store, d)), distanceM: Math.round(m)})));
  return json({drops, tokens: await tokensOf(ctx.conn, drops.flatMap((d) => [d.mint, ...(d.prizes ?? []).map((p) => p.mint)]))});
}
