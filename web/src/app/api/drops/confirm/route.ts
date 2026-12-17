import type {NextRequest} from "next/server";
import {confirmDrop} from "@/drops/create";
import {adminWallet, dropsContext, json, liveChainReads, nowSecs, readJson} from "@/drops/http";

/** POST {dropId} or {groupId}: admins only. Activates the drop's rows whose accounts landed; abandons ones that never will. */
export async function POST(request: NextRequest): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  const wallet = adminWallet(request, ctx);
  if (wallet instanceof Response) return wallet;
  if (ctx.conn === null) return json({error: "SOLANA_RPC_URL is not set on the server."}, 503);
  const b = (await readJson(request)) as {dropId?: unknown; groupId?: unknown} | null;
  const r = await confirmDrop(typeof b?.groupId === "string" ? {groupId: b.groupId} : b?.dropId, {store: ctx.store, chain: liveChainReads(ctx.conn, ctx.program), nowSecs: nowSecs()}).catch(() => ({ok: false as const, status: 503, errors: ["Solana couldn't be read. Try again."]}));
  return r.ok ? json(r.value) : json({error: r.errors.join(" ")}, r.status);
}
