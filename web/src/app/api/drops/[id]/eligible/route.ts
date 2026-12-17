import type {NextRequest} from "next/server";
import {parseWallet} from "@/drops/auth";
import {checkConditions, hasConditions} from "@/drops/conditions";
import {claimerIp} from "@/drops/ip";
import {allowIp, dropsContext, json, nowSecs, TOO_MANY} from "@/drops/http";
import {holdFloorFor, NO_PRICE, withHoldFloor} from "@/drops/price";
import {takeSnapshot, tokenHolding} from "@/drops/snapshot";
import {tokenInfo} from "@/drops/token-info";
import {openXSession, X_SESSION_COOKIE, xCookieSecret} from "@/lib/x-session";

/**
 * GET ?wallet=: whether that wallet meets this drop's conditions, so the claim page can say so
 * before anyone walks there. A preview only: the claim checks everything again (and X properly).
 * Answers {ok: true} or {ok: false, reason}.
 */
export async function GET(request: NextRequest, {params}: {params: Promise<{id: string}>}): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (!allowIp("eligible", claimerIp(request.headers), 300)) return json({error: TOO_MANY}, 429);
  const {id} = await params;
  const drop = /^\d{1,20}$/.test(id) ? await ctx.store.getDrop(id) : null;
  if (drop === null || drop.type === "sleigh_pot") return json({error: "There's no drop here."}, 404);
  const wallet = parseWallet(request.nextUrl.searchParams.get("wallet"));
  if (wallet === null) return json({error: "Give a wallet."}, 400);
  let cond = await ctx.store.getConditions(drop.groupId);
  if (cond === null || !hasConditions(cond.conditions)) return json({ok: true});
  const conn = ctx.conn;
  const floored = await withHoldFloor(cond.conditions, holdFloorFor(conn));
  if (!floored.ok) return json({ok: false, reason: NO_PRICE});
  const c = floored.conditions;
  if (c.hold?.mode === "snapshot" && cond.snapshotAt === null && conn !== null) {
    await takeSnapshot(ctx.store, conn, drop.groupId, nowSecs()).catch(() => {});
    cond = (await ctx.store.getConditions(drop.groupId)) ?? cond;
  }
  const secret = xCookieSecret();
  // The X preview trusts the session's presence; the claim itself checks the account's age and followers.
  const xs = secret === null ? null : openXSession(secret, request.cookies.get(X_SESSION_COOKIE)?.value);
  const t = c.hold !== null && conn !== null ? await tokenInfo(conn, c.hold.mint).then((r) => (r.ok ? r.info : null), () => null) : null;
  const label =
    c.hold === null ? "" : t !== null ? `at least ${(Number(BigInt(c.hold.minimum)) / 10 ** t.decimals).toLocaleString("en-US")} ${t.symbol ?? `${c.hold.mint.slice(0, 4)}…${c.hold.mint.slice(-4)}`}` : `at least ${c.hold.minimum} units`;
  const verdict = checkConditions(
    c,
    {
      inSnapshot: c.hold?.mode === "snapshot" ? (cond.snapshotAt === null ? null : await ctx.store.isEligible(drop.groupId, "snapshot", wallet)) : null,
      balance: c.hold && conn !== null ? await tokenHolding(conn, wallet, c.hold.mint) : null,
      xVerified: xs !== null,
      onAllowlist: c.allowlist ? await ctx.store.isEligible(drop.groupId, "allow", wallet) : true,
    },
    label,
  );
  return json(verdict.ok ? {ok: true} : {ok: false, reason: verdict.reason});
}
