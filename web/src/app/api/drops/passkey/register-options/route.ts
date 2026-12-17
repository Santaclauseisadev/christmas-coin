import {claimerIp} from "@/drops/ip";
import {allowIp, dropsContext, json, nowSecs, TOO_MANY} from "@/drops/http";
import {registrationOptions, relyingParty} from "@/drops/passkeys";

/** POST: WebAuthn options to create this phone's passkey, with a fresh challenge. */
export async function POST(request: Request): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (!allowIp("passkey-reg", claimerIp(request.headers), 20)) return json({error: TOO_MANY}, 429);
  return json(await registrationOptions(ctx.store, relyingParty(ctx.origin), nowSecs()));
}
