import type {NextRequest} from "next/server";
import {deskDrop, dropsContext, json, NOT_THIS_SITE, nowSecs, readJson, sameSite} from "@/drops/http";
import {placeRows} from "@/drops/store";

/**
 * POST {claimId, action: "release" | "reject"}: admins only. The team's call on a claim the payout
 * review held. Release puts it back in the queue with a reason starting "released", which the
 * worker reads as "never hold this one again"; reject ends it.
 */
export async function POST(request: NextRequest, {params}: {params: Promise<{id: string}>}): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  if (!sameSite(request, ctx.origin)) return json({error: NOT_THIS_SITE}, 403);
  const own = await deskDrop(request, ctx, (await params).id);
  if (own instanceof Response) return own;
  const b = (await readJson(request)) as {claimId?: unknown; action?: unknown} | null;
  if (typeof b?.claimId !== "string" || (b.action !== "release" && b.action !== "reject")) return json({error: "Give a claim id and release or reject."}, 400);
  const claim = await ctx.store.getClaim(b.claimId);
  // A claim on any prize at this place.
  const ids = new Set((await placeRows(ctx.store, own.drop)).map((r) => r.id));
  if (claim === null || !ids.has(claim.dropId)) return json({error: "No such claim on this drop."}, 404);
  const ok =
    b.action === "release"
      ? await ctx.store.setClaimStatus(claim.id, ["held"], "queued", `released by ${own.wallet === "desk" ? "the admin desk" : `admin ${own.wallet}`}`, nowSecs())
      : await ctx.store.setClaimStatus(claim.id, ["held"], "rejected", `rejected by ${own.wallet === "desk" ? "the admin desk" : `admin ${own.wallet}`}`, nowSecs());
  return ok ? json({claimId: claim.id, status: b.action === "release" ? "queued" : "rejected"}) : json({error: "Only held claims can be released or rejected."}, 409);
}
