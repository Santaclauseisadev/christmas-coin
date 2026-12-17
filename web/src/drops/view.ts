/** What the drops API shows: a drop without its secrets, and the team's claim summary. */
import {assetOf, isLead, placeRows, type ClaimRow, type ClaimStatus, type DropRow, type DropsStore} from "./store";

/** One prize of a place with several. */
export interface PrizeView {
  readonly id: string;
  readonly mint: string;
  readonly tokenProgram: string;
  readonly amountPerClaim: string;
  readonly claimLimit: number;
  readonly claimsLeft: number;
}

function publicRow(d: DropRow, liveClaims: number) {
  return {
    id: d.id,
    group: d.groupId,
    place: d.place,
    pubkey: d.pubkey,
    title: d.title,
    creator: d.creator,
    mint: d.mint,
    tokenProgram: d.tokenProgram,
    type: d.type,
    codeKind: d.codeKind,
    lat: d.lat,
    lng: d.lng,
    radiusM: d.radiusM,
    country: d.country,
    amountPerClaim: d.amountPerClaim,
    claimLimit: d.claimLimit,
    claimsLeft: Math.max(0, d.claimLimit - liveClaims),
    opensAt: d.opensAt,
    expiresAt: d.expiresAt,
    allowXMulti: d.allowXMulti === true,
    status: d.status,
    imageUrl: d.imageUrl ?? null,
  };
}

/**
 * A place as the public sees it. With several prizes (`prizes`, every row of the place with its live
 * claims), the place is its lead row with the prizes' limits and claims left added up, and `prizes`
 * lists each one; a one-prize place reads as a plain drop.
 */
export function publicDrop(d: DropRow, liveClaims: number, prizes?: readonly {row: DropRow; live: number}[]): ReturnType<typeof publicRow> & {prizes?: PrizeView[]} {
  const base = publicRow(d, liveClaims);
  if (prizes === undefined || prizes.length <= 1) return base;
  const left = (p: {row: DropRow; live: number}) => (p.row.status === "active" || p.row.status === "paused" ? Math.max(0, p.row.claimLimit - p.live) : 0);
  return {
    ...base,
    claimLimit: prizes.reduce((n, p) => n + p.row.claimLimit, 0),
    claimsLeft: prizes.reduce((n, p) => n + left(p), 0),
    prizes: [...prizes]
      .sort((a, b) => assetOf(a.row) - assetOf(b.row))
      .map((p): PrizeView => ({id: p.row.id, mint: p.row.mint, tokenProgram: p.row.tokenProgram, amountPerClaim: p.row.amountPerClaim, claimLimit: p.row.claimLimit, claimsLeft: left(p)})),
  };
}

export type PublicDrop = ReturnType<typeof publicDrop>;

/** The place `d` belongs to, as `publicDrop` shows it: its lead row, with every prize. */
export async function publicPlace(store: DropsStore, d: DropRow): Promise<PublicDrop> {
  const rows = await placeRows(store, d);
  const lead = rows.find(isLead) ?? d;
  const prizes = await Promise.all(rows.map(async (row) => ({row, live: await store.liveClaimCount(row.id)})));
  return publicDrop(lead, prizes.find((p) => p.row.id === lead.id)?.live ?? 0, prizes);
}

/** Keeps one row per place (its lead when present), in the order given: for lists of drops. */
export function onePerPlace(rows: readonly DropRow[]): DropRow[] {
  const by = new Map<string, DropRow>();
  for (const r of rows) {
    const key = `${r.groupId}:${r.place}`;
    const had = by.get(key);
    if (had === undefined || assetOf(r) < assetOf(had)) by.set(key, r);
  }
  const keep = new Set(by.values());
  return rows.filter((r) => keep.has(r));
}

export function claimSummary(claims: readonly ClaimRow[]) {
  const counts: Record<ClaimStatus, number> = {queued: 0, held: 0, paid: 0, rejected: 0};
  for (const c of claims) counts[c.status]++;
  return {
    counts,
    /** About 100 m precision, for the claims map. */
    points: claims.filter((c) => c.status !== "rejected" && c.coarseLat !== null && c.coarseLng !== null).map((c) => ({lat: c.coarseLat!, lng: c.coarseLng!, status: c.status})),
    held: claims.filter((c) => c.status === "held").map((c) => ({id: c.id, wallet: c.wallet, xAccount: c.xAccount ?? null, createdAt: c.createdAt, reason: c.reason})),
    recent: claims.slice(0, 50).map((c) => ({id: c.id, wallet: c.wallet, status: c.status, createdAt: c.createdAt, paidSig: c.paidSig})),
  };
}
