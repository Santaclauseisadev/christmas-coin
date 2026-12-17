import type {NextRequest} from "next/server";
import {solUsd} from "@/drops/price";
import {deskActor, dropsContext, json, NOT_THIS_SITE, nowSecs, readJson, sameSite} from "@/drops/http";
import {validateSettings} from "@/drops/sleigh";
import {liveSpawnPoints, loadSettings, potState} from "@/drops/sleigh-flow";

/**
 * GET: admins only. The sleigh settings, today's and upcoming pots (funded, claimed, reserved by
 * active sleigh drops, left) and the live sleigh drops as points rounded to about 100 m.
 * POST {settings}: admins only. Saves the settings (the switch, prize, distances, time, radius, X,
 * speed); the prize applies to pots funded from now on.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  const wallet = await deskActor(request, ctx);
  if (wallet instanceof Response) return wallet;
  const now = nowSecs();
  await ctx.store.expireSpawns(now);
  const pots = await Promise.all(
    (await ctx.store.sleighPots(now - 86_400)).map(async (p) => {
      const s = await potState(ctx.store, p, now);
      return {id: p.id, groupId: p.groupId, title: p.title, status: p.status, opensAt: p.opensAt, expiresAt: p.expiresAt, prizeLamports: p.amountPerClaim, claimLimit: p.claimLimit, claimed: s.claimed, reserved: s.reserved, left: s.left};
    }),
  );
  return json({wallet, settings: await loadSettings(ctx.store), pots, spawns: await liveSpawnPoints(ctx.store, now), now, solUsd: await solUsd()});
}

export async function POST(request: NextRequest): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (!sameSite(request, ctx.origin)) return json({error: NOT_THIS_SITE}, 403);
  const wallet = await deskActor(request, ctx);
  if (wallet instanceof Response) return wallet;
  const b = (await readJson(request)) as {settings?: unknown} | null;
  const v = validateSettings(b?.settings);
  if (!v.ok) return json({error: v.errors.join(" "), errors: v.errors}, 400);
  await ctx.store.saveSleighSettings(JSON.stringify(v.value), nowSecs(), wallet);
  return json({settings: v.value});
}
