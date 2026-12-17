import type {NextRequest} from "next/server";
import {adminDrop, dropsContext, json, NOT_THIS_SITE, nowSecs, sameSite} from "@/drops/http";
import {syncDrop} from "@/drops/lifecycle";
import {isLead, placeRows} from "@/drops/store";
import {publicPlace} from "@/drops/view";

/** POST: after an end-early or close transaction, re-reads the place (every prize) from the chain. */
export async function POST(request: NextRequest, {params}: {params: Promise<{id: string}>}): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (!sameSite(request, ctx.origin)) return json({error: NOT_THIS_SITE}, 403);
  const own = await adminDrop(request, ctx, (await params).id);
  if (own instanceof Response) return own;
  if (ctx.conn === null) return json({error: "SOLANA_RPC_URL is not set on the server."}, 503);
  const rows = [];
  for (const r of await placeRows(ctx.store, own.drop)) rows.push(await syncDrop(ctx.store, ctx.conn, r, nowSecs()));
  const drop = rows.find(isLead) ?? rows[0]!;
  return json({drop: await publicPlace(ctx.store, drop)});
}
