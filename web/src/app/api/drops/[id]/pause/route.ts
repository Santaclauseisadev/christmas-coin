import {PublicKey} from "@solana/web3.js";
import type {NextRequest} from "next/server";
import {readDropsConfig} from "@/drops/chain";
import {adminDrop, dropsContext, json, NOT_THIS_SITE, nowSecs, readJson, sameSite} from "@/drops/http";
import {pauseTransaction} from "@/drops/lifecycle";
import {placeRows} from "@/drops/store";

/**
 * POST {paused: boolean}: admins only. The site stops (or resumes) taking claims at this place at
 * once, every prize together. The
 * answer also carries the program's `pause_drop` transaction when the signed-in wallet may sign it
 * (the funding wallet or the program's admin): that also stops payouts on chain.
 */
export async function POST(request: NextRequest, {params}: {params: Promise<{id: string}>}): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (!sameSite(request, ctx.origin)) return json({error: NOT_THIS_SITE}, 403);
  const own = await adminDrop(request, ctx, (await params).id);
  if (own instanceof Response) return own;
  const {drop, wallet} = own;
  const b = (await readJson(request)) as {paused?: unknown} | null;
  if (typeof b?.paused !== "boolean") return json({error: "Say paused: true or false."}, 400);
  if (drop.status !== "active" && drop.status !== "paused") return json({error: "This drop isn't live."}, 409);
  const rows = (await placeRows(ctx.store, drop)).filter((r) => r.status === "active" || r.status === "paused");
  for (const r of rows) await ctx.store.setDropStatus(r.id, b.paused ? "paused" : "active", nowSecs());
  let transaction: string | null = null;
  if (ctx.conn !== null) {
    const config = await readDropsConfig(ctx.conn, ctx.program).catch(() => null);
    const may = wallet === drop.creator || config?.admin.toBase58() === wallet;
    if (may) transaction = await pauseTransaction(ctx.conn, ctx.program, new PublicKey(wallet), rows, b.paused).catch(() => null);
  }
  return json({id: drop.id, status: b.paused ? "paused" : "active", transaction});
}
