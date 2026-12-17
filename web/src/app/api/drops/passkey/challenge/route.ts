import {claimerIp} from "@/drops/ip";
import {allowIp, dropsContext, json, nowSecs, readJson, TOO_MANY} from "@/drops/http";
import {assertionOptions, relyingParty} from "@/drops/passkeys";

/** POST {deviceId?}: WebAuthn options with a fresh single-use challenge for a claim's passkey. Valid 5 minutes. */
export async function POST(request: Request): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (!allowIp("passkey-assert", claimerIp(request.headers), 60)) return json({error: TOO_MANY}, 429);
  const b = (await readJson(request)) as {deviceId?: unknown} | null;
  const deviceId = typeof b?.deviceId === "string" && /^[A-Za-z0-9_-]{16,1400}$/.test(b.deviceId) ? b.deviceId : null;
  return json(await assertionOptions(ctx.store, relyingParty(ctx.origin), deviceId, nowSecs()));
}
