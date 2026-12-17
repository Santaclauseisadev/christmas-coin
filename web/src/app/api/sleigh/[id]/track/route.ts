import type {NextRequest} from "next/server";
import {dropsContext, json, NOT_THIS_SITE, readJson, sameSite} from "@/drops/http";
import {trackSleigh} from "@/drops/sleigh-flow";
import {SIGN_IN_SLEIGH, sleighWallet} from "@/drops/sleigh-http";

/**
 * POST {reading}: one GPS reading of the walk to this sleigh drop (the page sends one every 20-30 s
 * while it is open). The trail decides at claim time whether the walk was believable. Answers the
 * readings so far and a `warning` when the last stretch was faster than walking.
 */
export async function POST(request: NextRequest, {params}: {params: Promise<{id: string}>}): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (!sameSite(request, ctx.origin)) return json({error: NOT_THIS_SITE}, 403);
  const wallet = sleighWallet(request, ctx.root);
  if (wallet === null) return json({error: SIGN_IN_SLEIGH}, 401);
  const {id} = await params;
  if (!/^[0-9a-f-]{36}$/.test(id)) return json({error: "There's no sleigh drop here."}, 404);
  const r = await trackSleigh(id, wallet, await readJson(request), {store: ctx.store, nowMs: Date.now()});
  return r.ok ? json(r.value) : json({error: r.message}, r.status);
}
