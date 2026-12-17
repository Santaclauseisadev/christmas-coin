import type {NextRequest} from "next/server";
import {dropsContext, json, nowSecs} from "@/drops/http";
import {publicSpawn} from "@/drops/sleigh-flow";
import {SIGN_IN_SLEIGH, sleighWallet} from "@/drops/sleigh-http";

/** GET: one of this browser's sleigh drops (its spot, circle, time left and status). */
export async function GET(request: NextRequest, {params}: {params: Promise<{id: string}>}): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  const wallet = sleighWallet(request, ctx.root);
  if (wallet === null) return json({error: SIGN_IN_SLEIGH}, 401);
  const {id} = await params;
  await ctx.store.expireSpawns(nowSecs());
  const s = /^[0-9a-f-]{36}$/.test(id) ? await ctx.store.getSpawn(id) : null;
  if (s === null || s.wallet !== wallet) return json({error: "There's no sleigh drop here."}, 404);
  return json({spawn: publicSpawn(s, (await ctx.store.trail(s.id)).length)});
}
