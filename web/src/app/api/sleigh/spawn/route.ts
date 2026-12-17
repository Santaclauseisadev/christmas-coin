import type {NextRequest} from "next/server";
import {claimerIp} from "@/drops/ip";
import {allowIp, dropsContext, json, NOT_THIS_SITE, readJson, sameSite, TOO_MANY} from "@/drops/http";
import {spawnSleigh} from "@/drops/sleigh-flow";
import {SIGN_IN_SLEIGH, sleighDeps, sleighWallet} from "@/drops/sleigh-http";

/**
 * POST {reading: {lat, lng, accuracy, at}}: a sleigh drop for the signed-in wallet (sleigh session),
 * at a safe public spot 200-1,000 m away (the settings' ring), for 30 minutes. See
 * `drops/sleigh-flow.ts` for every check. Answers the spawn {id, lat, lng, radiusM, expiresAt, ...};
 * 404 "No safe spot near you right now" when OpenStreetMap has none; 4xx with a plain reason; 503
 * `retry: true` when a lookup is down.
 */
export async function POST(request: NextRequest): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (!sameSite(request, ctx.origin)) return json({error: NOT_THIS_SITE}, 403);
  if (!allowIp("sleigh-spawn", claimerIp(request.headers), 30)) return json({error: TOO_MANY}, 429);
  const wallet = sleighWallet(request, ctx.root);
  if (wallet === null) return json({error: SIGN_IN_SLEIGH}, 401);
  const r = await spawnSleigh(wallet, await readJson(request), sleighDeps(request, ctx));
  return r.ok ? json({spawn: r.value}) : json({error: r.message, retry: r.retry}, r.status);
}
