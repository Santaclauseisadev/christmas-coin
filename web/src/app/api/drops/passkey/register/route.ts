import {claimerIp} from "@/drops/ip";
import {allowIp, dropsContext, json, nowSecs, readJson, TOO_MANY} from "@/drops/http";
import {registerDevice, relyingParty} from "@/drops/passkeys";

/**
 * POST {response}: the browser's `navigator.credentials.create` result. Stores the passkey's public
 * key; the answer's `deviceId` (the credential id) is this phone's identity for the per-phone limits.
 */
export async function POST(request: Request): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (!allowIp("passkey-reg-verify", claimerIp(request.headers), 20)) return json({error: TOO_MANY}, 429);
  const b = (await readJson(request)) as {response?: unknown} | null;
  const r = await registerDevice(ctx.store, relyingParty(ctx.origin), b?.response, nowSecs());
  return r.ok ? json({deviceId: r.deviceId}) : json({error: r.reason}, 400);
}
