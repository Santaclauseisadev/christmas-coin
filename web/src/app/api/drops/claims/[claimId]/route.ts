import {dropsContext, json} from "@/drops/http";

/**
 * GET: where one claim stands, for the claim page's "On its way" screen: status and, once paid, the
 * payout signature. The id is the random one the claim answer gave this phone, so only it knows to
 * ask; nothing else about the claim is shown.
 */
export async function GET(request: Request, {params}: {params: Promise<{claimId: string}>}): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  const {claimId} = await params;
  const claim = /^[0-9a-f-]{36}$/.test(claimId) ? await ctx.store.getClaim(claimId) : null;
  if (claim === null) return json({error: "No such claim."}, 404);
  // A held claim reads as waiting to the claimer: the review is the team's business.
  const status = claim.status === "held" ? "queued" : claim.status;
  return json({status, paidSig: claim.paidSig, dropId: claim.dropId});
}
