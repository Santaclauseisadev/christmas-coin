import {claimerIp} from "@/drops/ip";
import {allowIp, dropsContext, json, nowSecs, readJson, TOO_MANY} from "@/drops/http";
import {parsePushSubscription, vapidPublicKey} from "@/drops/push";

/** GET: the public key browsers subscribe with, or null when pings are off here. */
export function GET(): Response {
  return json({publicKey: vapidPublicKey()});
}

/**
 * POST {claimId, subscription}: "ping me when it lands". The subscription is kept for the wallet
 * that made the claim; the claim id (random, known only to the phone that claimed) is the proof.
 */
export async function POST(request: Request): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (vapidPublicKey() === null) return json({error: "Notifications aren't switched on here."}, 503);
  if (!allowIp("push", claimerIp(request.headers), 30)) return json({error: TOO_MANY}, 429);
  const b = (await readJson(request)) as {claimId?: unknown; subscription?: unknown} | null;
  const claim = typeof b?.claimId === "string" && /^[0-9a-f-]{36}$/.test(b.claimId) ? await ctx.store.getClaim(b.claimId) : null;
  if (claim === null) return json({error: "No such claim."}, 404);
  const sub = parsePushSubscription(b?.subscription);
  if (sub === null) return json({error: "That notification subscription isn't valid."}, 400);
  await ctx.store.savePushSub({...sub, wallet: claim.wallet, createdAt: nowSecs()});
  return json({ok: true});
}

/** DELETE {endpoint}: stop pinging this browser. */
export async function DELETE(request: Request): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  const b = (await readJson(request)) as {endpoint?: unknown} | null;
  if (typeof b?.endpoint !== "string" || b.endpoint.length > 1_000) return json({error: "Give the endpoint."}, 400);
  await ctx.store.deletePushSub(b.endpoint);
  return json({ok: true});
}
