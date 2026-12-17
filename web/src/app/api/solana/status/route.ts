import type {NextRequest} from "next/server";
import {dropsContext, json} from "@/drops/http";

/** GET ?sig=: whether a transaction has confirmed, failed, or is still unknown. */
export async function GET(request: NextRequest): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (ctx.conn === null) return json({error: "SOLANA_RPC_URL is not set on the server."}, 503);
  const sig = request.nextUrl.searchParams.get("sig") ?? "";
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(sig)) return json({error: "Give a transaction signature."}, 400);
  try {
    const s = (await ctx.conn.getSignatureStatuses([sig], {searchTransactionHistory: true})).value[0];
    if (s === null || s === undefined) return json({status: "unknown"});
    if (s.err !== null) return json({status: "failed", error: JSON.stringify(s.err)});
    return json({status: s.confirmationStatus === "processed" ? "pending" : "confirmed"});
  } catch {
    return json({status: "unknown"});
  }
}
