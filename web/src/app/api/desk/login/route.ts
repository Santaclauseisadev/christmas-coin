import {NextResponse, type NextRequest} from "next/server";
import {cookieOptions} from "@/drops/auth";
import {ipHash} from "@/drops/crypto";
import {DESK_COOKIE, DESK_SESSION_SECS, login} from "@/drops/desk";
import {dropsContext, json, NOT_THIS_SITE, nowSecs, readJson, sameSite} from "@/drops/http";
import {claimerIp} from "@/drops/ip";

/** POST {password}: opens the admin desk for 12 hours. Wrong guesses are limited (`desk.ts`). */
export async function POST(request: NextRequest): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (!sameSite(request, ctx.origin)) return json({error: NOT_THIS_SITE}, 403);
  const b = (await readJson(request)) as {password?: unknown} | null;
  const ip = claimerIp(request.headers);
  const r = await login(ctx.store, ctx.root, b?.password, ip === null ? "unknown" : ipHash(ctx.root, ip), nowSecs());
  if (!r.ok) return json({error: r.error}, r.status);
  const res = NextResponse.json({ok: true}, {headers: {"cache-control": "no-store"}});
  res.cookies.set(DESK_COOKIE, r.cookie, {...cookieOptions(DESK_SESSION_SECS), sameSite: "strict"});
  return res;
}
