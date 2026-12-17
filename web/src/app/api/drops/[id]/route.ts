import {dropsContext, json, landed, nowSecs} from "@/drops/http";
import {holdFloorFor, minHoldUsd, withHoldFloor} from "@/drops/price";
import {SOL_INFO, tokenInfo, type TokenInfo} from "@/drops/token-info";
import {isNativeSol, isNftDrop} from "@/drops/mint";
import {isLead, placeRows, type DropRow, type NftRow} from "@/drops/store";
import {publicPlace} from "@/drops/view";
import type {DropsContext} from "@/drops/http";

/** A row's token for the page: SOL, the NFT collection, or the mint's name, symbol and decimals. */
async function tokenOf(ctx: DropsContext, r: DropRow, nft: NftRow | null): Promise<Pick<TokenInfo, "mint" | "decimals" | "name" | "symbol"> & Partial<TokenInfo>> {
  if (isNftDrop(r.tokenProgram)) return {mint: r.mint, decimals: 0, name: nft?.name ?? "NFT", symbol: "NFT", transferFeeBps: 0, uiMultiplier: 1, permanentDelegate: false};
  if (isNativeSol(r.mint)) return SOL_INFO;
  const t = ctx.conn === null ? null : await tokenInfo(ctx.conn, r.mint).then((x) => (x.ok ? x.info : null), () => null);
  return t ?? {mint: r.mint, decimals: 0, name: null, symbol: null};
}

/**
 * GET: one place of a drop, for the claim page (no secrets), with its token's name, decimals and
 * display multiplier. Any prize's id answers with the place (its lead row); with several prizes,
 * `prizeTokens` has each prize's token, in `prizes` order. A place still pending is checked on chain
 * and activated if it has landed. Also: the drop's conditions (the rules, never an allowlist) and,
 * for an NFT drop, the NFT's name and picture.
 */
export async function GET(request: Request, {params}: {params: Promise<{id: string}>}): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  const {id} = await params;
  const asked = /^\d{1,20}$/.test(id) ? await ctx.store.getDrop(id) : null;
  if (asked === null || asked.status === "abandoned" || asked.type === "sleigh_pot") return json({error: "There's no drop here."}, 404);
  const rows: DropRow[] = [];
  for (let row of await placeRows(ctx.store, asked)) {
    if (row.status === "pending" && (await landed(ctx, row))) {
      await ctx.store.setDropStatus(row.id, "active", nowSecs());
      row = {...row, status: "active"};
    }
    rows.push(row);
  }
  const drop = rows.find(isLead) ?? asked;
  if (drop.status === "pending") return json({error: "This drop is still being set up. Try again in a minute."}, 404);
  const nftRow = rows.some((r) => isNftDrop(r.tokenProgram)) ? await ctx.store.getNft(drop.groupId) : null;
  const token = await tokenOf(ctx, drop, nftRow);
  const prizeTokens = rows.length > 1 ? await Promise.all(rows.map((r) => tokenOf(ctx, r, nftRow))) : null;
  const cond = await ctx.store.getConditions(drop.groupId);
  const holdToken = cond?.conditions.hold ? await tokenOf(ctx, {...drop, mint: cond.conditions.hold.mint, tokenProgram: ""}, null) : null;
  return json({
    drop: await publicPlace(ctx.store, drop),
    token,
    ...(prizeTokens !== null ? {prizeTokens} : {}),
    // The hold minimum as it stands now: the drop's own, or $20 worth at today's price if more.
    conditions: cond === null ? null : await withHoldFloor(cond.conditions, holdFloorFor(ctx.conn)).then((f) => (f.ok ? f.conditions : {...cond.conditions, hold: cond.conditions.hold && {...cond.conditions.hold, minUsd: minHoldUsd()}})),
    holdToken,
    nft: nftRow === null ? null : {name: nftRow.name, image: nftRow.imageUri},
  });
}
