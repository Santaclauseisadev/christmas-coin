import type {NextRequest} from "next/server";
import {xOAuthClient} from "@/lib/x-oauth";
import {openXSession, X_SESSION_COOKIE, xCookieSecret} from "@/lib/x-session";

/**
 * GET: whether X verification is set up here (`available`), and whether this browser has a live X
 * sign-in and its handle. Never the token.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const secret = xCookieSecret();
  const available = secret !== null && xOAuthClient() !== null;
  const s = secret === null ? null : openXSession(secret, request.cookies.get(X_SESSION_COOKIE)?.value);
  return Response.json(s === null ? {available, signedIn: false} : {available, signedIn: true, login: s.username}, {headers: {"cache-control": "no-store"}});
}
