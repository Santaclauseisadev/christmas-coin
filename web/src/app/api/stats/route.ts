import {demoStats, demoStatsOn} from "@/drops/demo-stats";
import {dropsContext, nowSecs} from "@/drops/http";
import {liveStats} from "@/drops/stats";
import {tokensOf} from "@/drops/tokens-of";

/**
 * GET: the home page's live board (`drops/stats.ts`): live drops by city, the latest paid claims,
 * and prizes paid so far, with the tokens' names and pictures. Public and cached for 20 seconds.
 */
export async function GET(request: Request): Promise<Response> {
  if (demoStatsOn()) return Response.json(await demoStats(nowSecs()), {headers: {"cache-control": "no-store"}});
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  const stats = await liveStats(ctx.store, nowSecs());
  const mints = [...stats.recent.filter((r) => !r.nft).map((r) => r.mint), ...stats.totals.prizes.filter((p) => !p.nft).map((p) => p.mint)];
  const tokens = await tokensOf(ctx.conn, mints);
  return Response.json({...stats, tokens}, {headers: {"cache-control": "public, max-age=10, s-maxage=20, stale-while-revalidate=60"}});
}
