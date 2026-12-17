import type {NextRequest} from "next/server";
import {dropsContext, json, readJson} from "@/drops/http";
import {relyingParty} from "@/drops/passkeys";
import {claimSleigh} from "@/drops/sleigh-flow";
import {sleighDeps} from "@/drops/sleigh-http";

/**
 * POST {message, signature, passkey?, readings}: claim this sleigh drop. The same checks as a drop
 * claim (wallet signature for "Sign in to claim Christmas Coin sleigh drop <id>.", optional passkey,
 * rate limits, network, GPS inside the spot's circle and real, impossible travel, the holder
 * balance now) plus the walk, then a claim queued on the day's pot for the payout worker.
 */
export async function POST(request: NextRequest, {params}: {params: Promise<{id: string}>}): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  const {id} = await params;
  const r = await claimSleigh(id, await readJson(request), {...sleighDeps(request, ctx), domain: ctx.domain, rp: relyingParty(ctx.origin)});
  return r.ok ? json({claimId: r.value.claimId, status: "queued", message: r.value.message}) : json({error: r.message, retry: r.retry}, r.status);
}
