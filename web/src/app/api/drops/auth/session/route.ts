import {NextResponse, type NextRequest} from "next/server";
import {cookieOptions, MANAGE_STATEMENT, SESSION_COOKIE, SESSION_SECS, sealSession, verifySignIn} from "@/drops/auth";
import {isAdmin} from "@/drops/config";
import {dropsContext, json, NOT_ADMIN, NOT_THIS_SITE, nowSecs, readJson, sameSite, sessionWallet} from "@/drops/http";

/** GET: the wallet signed in here, if any, and whether it is on the admin list. */
export function GET(request: NextRequest): Response {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  const wallet = sessionWallet(request, ctx.root);
  return json(wallet === null ? {signedIn: false} : {signedIn: true, wallet, admin: isAdmin(wallet)});
}

/**
 * POST {message, signature}: a signed "manage" sign-in by an admin wallet becomes a sealed HttpOnly
 * session cookie (7 days). The message must come from `/api/drops/auth/nonce`.
 */
export async function POST(request: NextRequest): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (!sameSite(request, ctx.origin)) return json({error: NOT_THIS_SITE}, 403);
  const b = (await readJson(request)) as {message?: unknown; signature?: unknown} | null;
  const now = nowSecs();
  const r = await verifySignIn(ctx.store, {message: b?.message, signature: b?.signature, purpose: "manage", statement: MANAGE_STATEMENT, domain: ctx.domain, now});
  if (!r.ok) return json({error: r.reason}, 401);
  if (!isAdmin(r.wallet)) return json({error: NOT_ADMIN, wallet: r.wallet}, 403);
  const res = NextResponse.json({signedIn: true, wallet: r.wallet, admin: true}, {headers: {"cache-control": "no-store"}});
  res.cookies.set(SESSION_COOKIE, sealSession(ctx.root, {wallet: r.wallet, exp: now + SESSION_SECS}), cookieOptions(SESSION_SECS));
  return res;
}

/** DELETE: sign out. */
export function DELETE(): Response {
  const res = NextResponse.json({signedIn: false}, {headers: {"cache-control": "no-store"}});
  res.cookies.set(SESSION_COOKIE, "", cookieOptions(0));
  return res;
}
