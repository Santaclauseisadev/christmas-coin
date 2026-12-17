import type {NextRequest} from "next/server";
import {deskDrop, dropsContext, json, nowSecs} from "@/drops/http";
import {claimsPerHour, dropStats, syncDrop, vaultLeft} from "@/drops/lifecycle";
import {isLead, placeRows, type DropRow} from "@/drops/store";
import {claimSummary, publicPlace} from "@/drops/view";

/**
 * GET: admins only. One place of a drop, every prize included: claim counts by status, coarse map
 * points (about 100 m), held claims to release or reject, the latest claims, what is left in it
 * (`prizeLeft` per prize), how many codes were printed, and the drop's other places.
 */
export async function GET(request: NextRequest, {params}: {params: Promise<{id: string}>}): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  const own = await deskDrop(request, ctx, (await params).id);
  if (own instanceof Response) return own;
  const rows: DropRow[] = [];
  for (const r of await placeRows(ctx.store, own.drop)) rows.push(ctx.conn === null ? r : await syncDrop(ctx.store, ctx.conn, r, nowSecs()));
  const drop = rows.find(isLead) ?? rows[0]!;
  const claims = (await Promise.all(rows.map((r) => ctx.store.claimsForDrop(r.id)))).flat().sort((a, b) => b.createdAt - a.createdAt);
  const leftOf = async (r: DropRow) => (r.status === "closed" ? "0" : ctx.conn === null ? null : await vaultLeft(ctx.conn, r));
  const left = await leftOf(drop);
  const places = (await ctx.store.dropsByGroup(drop.groupId)).filter((d) => d.status !== "abandoned" && isLead(d)).map((d) => ({id: d.id, place: d.place, lat: d.lat, lng: d.lng}));
  const cond = await ctx.store.getConditions(drop.groupId);
  const nft = await ctx.store.getNft(drop.groupId);
  return json({
    drop: await publicPlace(ctx.store, drop),
    tier: drop.tier,
    codesIssued: drop.codeKind === "single_use" ? await ctx.store.countCodes(drop.id) : null,
    claims: claimSummary(claims),
    stats: dropStats(claims),
    perHour: claimsPerHour(claims),
    vaultLeft: left,
    ...(rows.length > 1 ? {prizeLeft: await Promise.all(rows.map(leftOf))} : {}),
    places,
    conditions: cond?.conditions ?? null,
    nft: nft === null ? null : {name: nft.name, image: nft.imageUri, collection: nft.collection},
    fundedByYou: drop.creator === own.wallet,
  });
}
