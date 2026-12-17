import type {NextRequest} from "next/server";
import {confirmDrop} from "@/drops/create";
import {deskActor, dropsContext, json, liveChainReads, nowSecs} from "@/drops/http";
import {dropStats, syncDrop} from "@/drops/lifecycle";
import {placeRows, type DropRow} from "@/drops/store";
import {onePerPlace, publicPlace} from "@/drops/view";

/**
 * GET: admins only. Every place of every team drop (abandoned ones left out), newest first, with
 * its claim numbers (every prize at the place counted) and recent activity, for the dashboard.
 * Pending drops are checked on chain first, and ended ones re-read so a close made elsewhere shows.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  const wallet = await deskActor(request, ctx);
  if (wallet instanceof Response) return wallet;
  const now = nowSecs();
  const all = await ctx.store.allDrops();
  if (ctx.conn !== null) {
    const chain = liveChainReads(ctx.conn, ctx.program);
    const groups = [...new Set(all.filter((d) => d.status === "pending").map((d) => d.groupId))];
    for (const groupId of groups) await confirmDrop({groupId}, {store: ctx.store, chain, nowSecs: now}).catch(() => null);
  }
  // Sleigh pots have their own page (/admin/sleigh).
  const rows = onePerPlace((await ctx.store.allDrops()).filter((d) => d.status !== "abandoned" && d.type !== "sleigh_pot"));
  const drops = await Promise.all(
    rows.map(async (row) => {
      const prizes: DropRow[] = [];
      for (const r of await placeRows(ctx.store, row)) prizes.push(ctx.conn !== null && r.expiresAt <= now && r.status !== "abandoned" ? await syncDrop(ctx.store, ctx.conn, r, now) : r);
      const claims = (await Promise.all(prizes.map((r) => ctx.store.claimsForDrop(r.id)))).flat();
      const live = claims.filter((c) => c.status !== "rejected");
      return {
        ...(await publicPlace(ctx.store, prizes[0] ?? row)),
        stats: dropStats(claims),
        claims24h: live.filter((c) => c.createdAt >= now - 86_400).length,
        lastClaimAt: live.reduce((t, c) => Math.max(t, c.createdAt), 0) || null,
      };
    }),
  );
  return json({wallet, drops});
}
