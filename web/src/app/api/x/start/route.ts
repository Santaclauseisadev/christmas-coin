import {NextResponse, type NextRequest} from "next/server";
import {cookieOptions} from "@/drops/auth";
import {siteOriginFor} from "@/drops/config";
import {sealOAuthState, startXOAuth, X_CALLBACK_PATH, X_OAUTH_COOKIE, X_OAUTH_SECONDS, xOAuthClient} from "@/lib/x-oauth";
import {xCookieSecret} from "@/lib/x-session";

/**
 * GET ?back=/d/123: X's sign-in link for this browser, made before anyone taps, so the page can show
 * it as a real link (a phone then opens the X app). The state and PKCE verifier ride in a sealed
 * HttpOnly cookie until X sends the person back. `{url: null}` when X isn't set up here.
 */
export function GET(request: NextRequest): Response {
  const client = xOAuthClient();
  const secret = xCookieSecret();
  if (client === null || secret === null) return NextResponse.json({url: null}, {headers: {"cache-control": "no-store"}});
  const {url, state} = startXOAuth(client, `${siteOriginFor(request)}${X_CALLBACK_PATH}`, request.nextUrl.searchParams.get("back") ?? "/");
  const res = NextResponse.json({url}, {headers: {"cache-control": "no-store"}});
  res.cookies.set(X_OAUTH_COOKIE, sealOAuthState(secret, state), cookieOptions(X_OAUTH_SECONDS));
  return res;
}
