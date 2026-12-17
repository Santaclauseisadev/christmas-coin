import {NextResponse} from "next/server";
import {cookieOptions} from "@/drops/auth";
import {X_SESSION_COOKIE} from "@/lib/x-session";

/** POST: forgets this browser's X sign-in. */
export async function POST(): Promise<Response> {
  const res = NextResponse.json({ok: true}, {headers: {"cache-control": "no-store"}});
  res.cookies.set(X_SESSION_COOKIE, "", cookieOptions(0));
  return res;
}
