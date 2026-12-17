import {NextResponse, type NextRequest} from "next/server";
import {cookieOptions} from "@/drops/auth";
import {isAdmin} from "@/drops/config";
import {DESK_COOKIE, DESK_SESSION_SECS, openDesk, passwordProblem, sealDesk, setPassword, storedPassword, verifyPassword} from "@/drops/desk";
import {dropsContext, json, NOT_THIS_SITE, nowSecs, readJson, sameSite, sessionWallet} from "@/drops/http";

/**
 * POST {password, current?}: sets the desk password. The first one needs a signed-in admin wallet.
 * After that: an admin wallet, or the desk session plus the current password. Every other desk
 * session is signed out; this browser gets a fresh one.
 */
export async function POST(request: NextRequest): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (!sameSite(request, ctx.origin)) return json({error: NOT_THIS_SITE}, 403);
  const now = nowSecs();
  const b = (await readJson(request)) as {password?: unknown; current?: unknown} | null;
  const stored = await storedPassword(ctx.store);
  const wallet = sessionWallet(request, ctx.root);
  const viaWallet = wallet !== null && isAdmin(wallet);
  if (!viaWallet) {
    if (stored === null) return json({error: "Sign in with an admin wallet to set the first desk password."}, 401);
    const viaDesk = openDesk(ctx.root, request.cookies.get(DESK_COOKIE)?.value, stored, now);
    const knows = typeof b?.current === "string" && b.current.length <= 200 && (await verifyPassword(b.current, stored));
    if (!viaDesk || !knows) return json({error: "Give the current password to change it."}, 401);
  }
  const problem = passwordProblem(b?.password);
  if (problem !== null) return json({error: problem}, 400);
  await setPassword(ctx.store, b!.password as string, now, viaWallet ? wallet! : "desk");
  const fresh = await storedPassword(ctx.store);
  const res = NextResponse.json({ok: true}, {headers: {"cache-control": "no-store"}});
  res.cookies.set(DESK_COOKIE, sealDesk(ctx.root, fresh!, now), {...cookieOptions(DESK_SESSION_SECS), sameSite: "strict"});
  return res;
}
