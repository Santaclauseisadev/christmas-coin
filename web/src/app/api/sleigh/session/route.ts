import {NextResponse, type NextRequest} from "next/server";
import {cookieOptions, SLEIGH_STATEMENT, verifySignIn} from "@/drops/auth";
import {dropsContext, json, NOT_THIS_SITE, nowSecs, readJson, sameSite} from "@/drops/http";
import {SLEIGH_COOKIE, SLEIGH_SESSION_SECS, sealSleighSession} from "@/drops/sleigh-flow";
import {sleighWallet} from "@/drops/sleigh-http";

/** GET: the wallet of this browser's sleigh session, if any. */
export function GET(request: NextRequest): Response {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  const wallet = sleighWallet(request, ctx.root);
  return json(wallet === null ? {signedIn: false} : {signedIn: true, wallet});
}

/**
 * POST {message, signature}: a signed "Sign in to find Christmas Coin sleigh drops." message (from
 * /api/drops/auth/nonce, purpose "sleigh") becomes a sealed HttpOnly sleigh session (12 hours), used
 * to ask for a sleigh drop and to send the walk's readings. Any wallet may sign in.
 */
export async function POST(request: NextRequest): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (!sameSite(request, ctx.origin)) return json({error: NOT_THIS_SITE}, 403);
  const b = (await readJson(request)) as {message?: unknown; signature?: unknown} | null;
  const now = nowSecs();
  const r = await verifySignIn(ctx.store, {message: b?.message, signature: b?.signature, purpose: "sleigh", statement: SLEIGH_STATEMENT, domain: ctx.domain, now});
  if (!r.ok) return json({error: r.reason}, 401);
  const res = NextResponse.json({signedIn: true, wallet: r.wallet}, {headers: {"cache-control": "no-store"}});
  res.cookies.set(SLEIGH_COOKIE, sealSleighSession(ctx.root, r.wallet, now + SLEIGH_SESSION_SECS), cookieOptions(SLEIGH_SESSION_SECS));
  return res;
}

/** DELETE: end the sleigh session. */
export function DELETE(): Response {
  const res = NextResponse.json({signedIn: false}, {headers: {"cache-control": "no-store"}});
  res.cookies.set(SLEIGH_COOKIE, "", cookieOptions(0));
  return res;
}
