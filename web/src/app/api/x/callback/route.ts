import {NextResponse, type NextRequest} from "next/server";
import {cookieOptions} from "@/drops/auth";
import {siteOriginFor} from "@/drops/config";
import {exchangeXCode, openOAuthState, X_CALLBACK_PATH, X_OAUTH_COOKIE, xOAuthClient} from "@/lib/x-oauth";
import {sealXSession, xAccountOf, X_SESSION_COOKIE, X_SESSION_SECONDS, xCookieSecret} from "@/lib/x-session";

/**
 * GET ?code&state: X sending the person back after "Verify with X". The state must match this
 * browser's sealed cookie (nobody can finish a sign-in someone else started); the code is swapped
 * for X's token, X says whose account it is, and the token is sealed in the `xmas_x` cookie claims
 * read. Then back to the page with `?x=ok` or `?x=<why>`.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const origin = siteOriginFor(request);
  const client = xOAuthClient();
  const secret = xCookieSecret();
  const q = request.nextUrl.searchParams;
  const kept = secret === null ? null : openOAuthState(secret, request.cookies.get(X_OAUTH_COOKIE)?.value);
  const back = (why: string) => {
    const to = new URL(kept?.back ?? "/", origin);
    to.searchParams.set("x", why);
    const res = NextResponse.redirect(to, 303);
    res.cookies.set(X_OAUTH_COOKIE, "", cookieOptions(0));
    return res;
  };
  if (client === null || secret === null) return back("off");
  if (kept === null || q.get("state") !== kept.state) return back("expired");
  if (q.get("error") !== null) return back("cancelled");
  const code = q.get("code");
  if (code === null || code.length > 2_000) return back("failed");
  const t = await exchangeXCode(client, code, kept.verifier, `${origin}${X_CALLBACK_PATH}`);
  if (!t.ok) return back("failed");
  const who = await xAccountOf(t.token);
  if (!who.ok) return back(who.status === 429 ? "busy" : "failed");
  const res = back("ok");
  res.cookies.set(X_SESSION_COOKIE, sealXSession(secret, {token: t.token, id: who.id, username: who.username, exp: Math.floor(Date.now() / 1000) + X_SESSION_SECONDS}), cookieOptions(X_SESSION_SECONDS));
  return res;
}
