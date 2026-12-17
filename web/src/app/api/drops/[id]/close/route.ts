import type {NextRequest} from "next/server";
import {adminDrop, dropsContext, fundedBy, json, NOT_THIS_SITE, nowSecs, sameSite} from "@/drops/http";
import {closeTransaction, finishedOnChain, readDropAccount} from "@/drops/lifecycle";
import {placeRows} from "@/drops/store";

/**
 * POST: the `close_drop` transaction, once the drop can no longer pay (ended, or every claim paid).
 * What's left goes back to the funding wallet, with the rent and the unused buffer.
 */
export async function POST(request: NextRequest, {params}: {params: Promise<{id: string}>}): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (!sameSite(request, ctx.origin)) return json({error: NOT_THIS_SITE}, 403);
  const own = await adminDrop(request, ctx, (await params).id);
  if (own instanceof Response) return own;
  const notFunder = fundedBy(own.drop, own.wallet);
  if (notFunder !== null) return notFunder;
  if (ctx.conn === null) return json({error: "SOLANA_RPC_URL is not set on the server."}, 503);
  const acct = await readDropAccount(ctx.conn, own.drop.pubkey);
  if (acct === "error") return json({error: "Solana couldn't be read. Try again."}, 503);
  if (acct === null) return json({error: "This drop is already closed."}, 409);
  if (!finishedOnChain(acct, nowSecs())) return json({error: "A drop can be closed once it has ended or every claim is paid. End it early first."}, 409);
  // The place's other prizes close with it when they can.
  const more = [];
  for (const r of await placeRows(ctx.store, own.drop)) {
    if (r.id === own.drop.id || r.status === "closed" || r.status === "pending" || r.status === "abandoned") continue;
    const a = await readDropAccount(ctx.conn, r.pubkey);
    if (a !== null && a !== "error" && finishedOnChain(a, nowSecs())) more.push(r);
  }
  return json({transaction: await closeTransaction(ctx.conn, ctx.program, [own.drop, ...more])});
}
