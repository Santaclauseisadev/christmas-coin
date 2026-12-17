import type {NextRequest} from "next/server";
import {hashCode, newSingleUseCode, qrPayload} from "@/drops/codes";
import {adminDrop, dropsContext, json, NOT_THIS_SITE, nowSecs, readJson, sameSite} from "@/drops/http";

/** At most this many codes per request. */
const MAX_BATCH = 500;

/**
 * POST {count}: admins only. Makes single-use codes for a printable sheet. The codes are returned
 * ONCE, in this answer; the server keeps only their hashes, so a lost sheet can't be reprinted (make
 * more instead). In total a drop can have as many codes as its claim limit.
 */
export async function POST(request: NextRequest, {params}: {params: Promise<{id: string}>}): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (!sameSite(request, ctx.origin)) return json({error: NOT_THIS_SITE}, 403);
  const own = await adminDrop(request, ctx, (await params).id);
  if (own instanceof Response) return own;
  const drop = own.drop;
  if (drop.codeKind !== "single_use") return json({error: "This drop doesn't use single-use codes."}, 409);
  if (drop.status === "abandoned" || drop.status === "pending") return json({error: "This drop isn't live yet."}, 409);
  const b = (await readJson(request)) as {count?: unknown} | null;
  const count = b?.count;
  if (!Number.isInteger(count) || (count as number) < 1) return json({error: "Say how many codes to make."}, 400);
  const issued = await ctx.store.countCodes(drop.id);
  const room = drop.claimLimit - issued;
  if (room <= 0) return json({error: "This drop already has a code for every claim."}, 409);
  const n = Math.min(count as number, room, MAX_BATCH);
  const codes = Array.from({length: n}, () => newSingleUseCode());
  await ctx.store.insertCodes(drop.id, codes.map(hashCode), nowSecs());
  return json({drop: {id: drop.id, title: drop.title}, codes: codes.map((code) => ({code, url: qrPayload(ctx.origin, drop.id, code)})), issued: issued + n, limit: drop.claimLimit});
}
