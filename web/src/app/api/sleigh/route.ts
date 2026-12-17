import {holdFloorFor} from "@/drops/price";
import type {NextRequest} from "next/server";
import {parseWallet} from "@/drops/auth";
import {dropsContext, json, nowSecs} from "@/drops/http";
import {sleighStatus} from "@/drops/sleigh-flow";
import {sleighWallet, xSessionOf} from "@/drops/sleigh-http";
import {tokenHolding} from "@/drops/snapshot";

/**
 * GET ?wallet=: what the map's "Find a sleigh drop near me" button shows: whether sleigh drops are
 * on, today's pot (claims left, when new ones stop), the rules, and for this wallet why the button is
 * grey (not a holder, X not verified, already done today, no pot, too late). Its active sleigh drop is
 * included only for the browser holding that wallet's sleigh session.
 */
export async function GET(request: NextRequest): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  const raw = request.nextUrl.searchParams.get("wallet");
  const wallet = raw === null || raw === "" ? null : parseWallet(raw);
  if (raw !== null && raw !== "" && wallet === null) return json({error: "That is not a Solana wallet address."}, 400);
  const conn = ctx.conn;
  const status = await sleighStatus(ctx.store, {
    wallet,
    sessionWallet: sleighWallet(request, ctx.root),
    xSignedIn: xSessionOf(request) !== null,
    now: nowSecs(),
    holding: conn === null ? undefined : (w, mint) => tokenHolding(conn, w, mint),
    holdFloor: holdFloorFor(conn),
  });
  return json(status);
}
