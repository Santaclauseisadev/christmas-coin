import {NextResponse, type NextRequest} from "next/server";
import {cookieOptions} from "@/drops/auth";
import {DESK_COOKIE} from "@/drops/desk";

/** POST: closes the admin desk in this browser. */
export async function POST(_request: NextRequest): Promise<Response> {
  const res = NextResponse.json({ok: true}, {headers: {"cache-control": "no-store"}});
  res.cookies.set(DESK_COOKIE, "", {...cookieOptions(0), sameSite: "strict"});
  return res;
}
