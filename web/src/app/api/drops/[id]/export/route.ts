import type {NextRequest} from "next/server";
import {deskDrop, dropsContext} from "@/drops/http";
import {claimersCsv} from "@/drops/lifecycle";
import {placeRows} from "@/drops/store";

/** GET: admins only. The place's claimers as CSV (every prize; wallet, X account id, time, status, payout signature). */
export async function GET(request: NextRequest, {params}: {params: Promise<{id: string}>}): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  const own = await deskDrop(request, ctx, (await params).id);
  if (own instanceof Response) return own;
  const claims = (await Promise.all((await placeRows(ctx.store, own.drop)).map((r) => ctx.store.claimsForDrop(r.id)))).flat();
  const csv = claimersCsv(own.drop, claims);
  return new Response(csv, {
    headers: {"content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="xmas-drop-${own.drop.id}-claimers.csv"`, "cache-control": "no-store"},
  });
}
