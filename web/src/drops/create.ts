/**
 * Creating a drop (team only), in two calls:
 *
 *   1. create:  the request is checked, every prize's mint is screened, fresh drop ids are reserved
 *               (`pending` rows, one per place and prize) and the `create_drop` transactions are
 *               built and co-signed by the quote key, for the admin's wallet to sign and send.
 *               Calling again with the group id (an expired blockhash, a closed wallet popup)
 *               rebuilds only the rows not yet on chain, with the same ids, for a while.
 *   2. confirm: rows whose `Drop` account has landed become `active`; rows that never landed are
 *               `abandoned` after ABANDON_SECS (their ids stay used forever).
 *
 * One creation is "a drop" to claimers: up to MAX_PLACES places, each offering up to MAX_PRIZES
 * prizes (SOL, a token, or an NFT minted per claim). Every place × prize is its own on-chain `Drop`
 * with its own limit and vault; each claim gets ONE prize.
 *
 * There is no fee: the program's fee field is always 0. The admin pays the deposits, a small SOL
 * buffer per claim (so claimers need no SOL) and the network fees.
 */
import {randomUUID} from "node:crypto";
import {Keypair, PublicKey} from "@solana/web3.js";
import type {NftMetadata} from "./arweave";
import {buildCreateTransactions, freshDropIds, type BuiltCreate} from "./chain";
import {newRotatingSecret} from "./codes";
import {hasConditions, parseConditions, publicConditions, type Conditions} from "./conditions";
import {openCollectionKey, sealCodeSecret, sealCollectionKey} from "./crypto";
import {validLatLng} from "./geo";
import {isDropImageUrl} from "./image-url";
import {bufferPerClaim, grossDeposit, isNativeSol, MAX_NFT_NAME, MIN_SOL_PER_CLAIM, MPL_CORE_ID, NATIVE_SOL, NFT_BUFFER_PER_CLAIM, screenMint, SOL_SCREENED, type ScreenedMint} from "./mint";
import {dropAddress, type DropsConfigAccount} from "./program";
import {assetOf, DEFAULT_TIER, isLead, type CodeKind, type DropRow, type DropStatus, type DropsStore, type DropTier, type DropType, type NftRow} from "./store";
import {publicDrop} from "./view";

export type Outcome<T> = {ok: true; value: T} | {ok: false; status: number; errors: string[]};
const bad = (status: number, ...errors: string[]) => ({ok: false, status, errors}) as const;

/** What the server reads from chain to build; replaced in tests. */
export interface ChainReads {
  config(): Promise<DropsConfigAccount | null>;
  mint(address: PublicKey): Promise<{owner: PublicKey; data: Buffer} | null>;
  /** The wallet's balance in its associated token account, raw; null if it has none. */
  balance(owner: PublicKey, mint: PublicKey, tokenProgram: PublicKey): Promise<bigint | null>;
  /** Which of these ids already have a `Drop` account on chain for this creator. */
  existing(creator: PublicKey, ids: readonly bigint[]): Promise<boolean[]>;
  /** A wallet's SOL; null if unknown (the wallet's own check then decides). */
  lamports(owner: PublicKey): Promise<bigint | null>;
  blockhash(): Promise<{blockhash: string; lastValidBlockHeight: number}>;
}

export const HOLD_REQUIRED = "Every drop is for Christmas Coin holders: give the Christmas Coin contract address (CA) and the minimum a wallet must hold.";
export const MIN_RADIUS_M = 25;
export const MAX_RADIUS_M = 5_000;
/** Claims one place (or one prize at a place) pays at most. */
export const MAX_CLAIM_LIMIT = 100_000;
/** Places one drop can have. */
export const MAX_PLACES = 100;
/** Prizes one drop can offer at each place. */
export const MAX_PRIZES = 3;
export const MIN_WINDOW_SECS = 15 * 60;
export const MAX_WINDOW_SECS = 31 * 86_400;
export const MAX_OPEN_AHEAD_SECS = 30 * 86_400;
/** A drop may be dated to open this far in the past (clock skew, a slow wallet). */
export const OPEN_SLACK_SECS = 10 * 60;
/** A pending drop can be rebuilt this long after it was first built. */
export const REBUILD_SECS = 10 * 60;
/** A pending drop that never landed is given up after this long. */
export const ABANDON_SECS = 15 * 60;
const U64_MAX = (1n << 64n) - 1n;

export interface ValidLocation {
  readonly lat: number;
  readonly lng: number;
  /** ISO 3166-1 alpha-2, as the map placed the pin. Claims must come from an IP there. */
  readonly country: string;
  readonly radiusM: number;
  /** Claims this place pays at most (with several prizes: theirs added up). */
  readonly claimLimit: number;
}

export interface ValidPrize {
  /** A base58 mint (the system program's address for SOL), or "" for an NFT prize. */
  readonly mint: string;
  readonly amountPerClaim: bigint;
  readonly nft: {readonly name: string} | null;
  /** Claims of this prize at each place; null for a one-prize drop (each place's own limit). */
  readonly claimsPerPlace: number | null;
}

export interface ValidDrop {
  /** "event" only for crowd venues (looser network review); "team" otherwise. */
  readonly tier: DropTier;
  readonly type: DropType;
  readonly codeKind: CodeKind | null;
  readonly title: string;
  readonly opensAt: number;
  readonly expiresAt: number;
  /** With a verified X account a person may collect every place (else one place per person). */
  readonly allowXMulti: boolean;
  readonly imageUrl: string | null;
  readonly conditions: Conditions;
  readonly locations: readonly ValidLocation[];
  /** Every prize; one entry for a one-prize drop. */
  readonly prizes: readonly ValidPrize[];
  /** The first prize's mint and amount (one-prize drops read these). */
  readonly mint: string;
  readonly amountPerClaim: bigint;
}

/** The on-chain `Drop`s a drop makes: one per place and prize, in place then prize order. */
export function dropRows<P extends {readonly claimsPerPlace: number | null}>(v: {readonly locations: readonly ValidLocation[]; readonly prizes: readonly P[]}) {
  return v.locations.flatMap((location, place) => v.prizes.map((prize, asset) => ({place, asset, location, prize, claimLimit: prize.claimsPerPlace ?? location.claimLimit})));
}

export type Validation = {ok: true; value: ValidDrop} | {ok: false; errors: string[]};

/**
 * Checks a raw request body. Every problem is listed, in words the team can act on.
 *
 * Places: `locations` ([{lat, lng, country, radiusM, claimLimit}]), or the flat fields for one.
 * Prizes: the flat `mint`/`amountPerClaim`/`nft` for one, `assets` ([{mint, amountPerClaim, nft,
 * claims}], 2 to MAX_PRIZES) for several; then each place's limit is the prizes' claims added up.
 */
export function validateDropRequest(body: unknown, nowSecs: number): Validation {
  const errors: string[] = [];
  const b = (body ?? {}) as Record<string, unknown>;

  const type = b.type === undefined ? "location_only" : b.type;
  if (type !== "location_code" && type !== "location_only") errors.push("The drop type must be Location + code or Location only.");
  let codeKind: CodeKind | null = null;
  if (type === "location_code") {
    codeKind = b.codeKind === "single_use" ? "single_use" : b.codeKind === "rotating" ? "rotating" : null;
    if (codeKind === null) errors.push("Pick the kind of code: rotating (on a screen at an event) or single-use (a printed sheet).");
  }

  const tier: DropTier = b.crowdEvent === true ? "event" : DEFAULT_TIER;

  const title = typeof b.title === "string" ? b.title.trim() : "";
  if (title.length < 1 || title.length > 60) errors.push("Give the drop a name of 1-60 characters.");

  const imageUrl = b.imageUrl === undefined || b.imageUrl === null || b.imageUrl === "" ? null : isDropImageUrl(b.imageUrl) ? b.imageUrl : undefined;
  if (imageUrl === undefined) errors.push("Upload the drop's picture again.");

  // Prizes: the flat fields for one, `assets` for two or more.
  const multi = b.assets !== undefined && b.assets !== null;
  const rawPrizes: Record<string, unknown>[] = multi ? (Array.isArray(b.assets) ? (b.assets as unknown[]).map((a) => (a ?? {}) as Record<string, unknown>) : []) : [b];
  if (multi && (rawPrizes.length < 2 || rawPrizes.length > MAX_PRIZES)) errors.push(`A drop offers 2 to ${MAX_PRIZES} prizes (or one, without "assets").`);
  const prizes = rawPrizes.slice(0, MAX_PRIZES).map((p, i) => parsePrize(p, multi ? i + 1 : null, imageUrl ?? null, errors));
  if (prizes.filter((p) => p.nft !== null).length > 1) errors.push("A drop can offer one NFT prize at most.");
  const mints = prizes.filter((p) => p.nft === null).map((p) => p.mint);
  if (new Set(mints).size !== mints.length) errors.push("Each prize must be a different token.");

  const o = b.opensAt;
  const e = b.expiresAt;
  if (!Number.isInteger(o) || !Number.isInteger(e)) errors.push("Give the opening and closing times.");
  else {
    const opens = o as number;
    const ends = e as number;
    if (opens < nowSecs - OPEN_SLACK_SECS) errors.push("The drop cannot open in the past.");
    if (opens > nowSecs + MAX_OPEN_AHEAD_SECS) errors.push("The drop must open within 30 days.");
    if (ends - opens < MIN_WINDOW_SECS) errors.push("The drop must run for at least 15 minutes.");
    else if (ends - opens > MAX_WINDOW_SECS) errors.push("A drop runs for at most 31 days.");
  }

  // Places: `locations`, or the flat fields for one.
  const rawPlaces: Record<string, unknown>[] = Array.isArray(b.locations) ? (b.locations as unknown[]).map((l) => (l ?? {}) as Record<string, unknown>) : b.lat !== undefined || b.lng !== undefined ? [b] : [];
  if (rawPlaces.length === 0) errors.push("Put the pin on the map.");
  if (rawPlaces.length > MAX_PLACES) errors.push(`A drop has at most ${MAX_PLACES} places.`);
  const locations: ValidLocation[] = [];
  rawPlaces.slice(0, MAX_PLACES).forEach((l, i) => {
    const n = rawPlaces.length > 1 ? ` ${i + 1}` : "";
    // Every problem of the place is listed, not only the first.
    let ok = true;
    if (!validLatLng(l.lat, l.lng)) {
      errors.push(rawPlaces.length > 1 ? `Place${n} needs a valid map position.` : "Put the pin on the map.");
      ok = false;
    }
    const country = typeof l.country === "string" ? l.country.trim().toUpperCase() : "";
    if (!/^[A-Z]{2}$/.test(country)) errors.push(rawPlaces.length > 1 ? `Place${n} needs its country (a two-letter code).` : "The pin needs its country (a two-letter code).");
    const r = l.radiusM;
    if (!Number.isInteger(r) || (r as number) < MIN_RADIUS_M || (r as number) > MAX_RADIUS_M) {
      errors.push(`${rawPlaces.length > 1 ? `Place${n}'s radius` : "The radius"} must be between ${MIN_RADIUS_M} m and ${MAX_RADIUS_M / 1000} km.`);
      ok = false;
    }
    // With several prizes the place's limit is theirs added up; each prize is its own `Drop`.
    const limit = multi ? prizes.reduce((sum, p) => sum + (p.claimsPerPlace ?? 0), 0) : l.claimLimit;
    if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > (multi ? MAX_CLAIM_LIMIT * MAX_PRIZES : MAX_CLAIM_LIMIT)) {
      if (!multi) errors.push(`The claim limit${rawPlaces.length > 1 ? ` of place${n}` : ""} must be between 1 and ${MAX_CLAIM_LIMIT.toLocaleString("en-US")}.`);
      ok = false;
    }
    if (!ok) return;
    locations.push({lat: l.lat as number, lng: l.lng as number, country, radiusM: r as number, claimLimit: limit as number});
  });
  // The vault holds amount × limit for each place and prize, and the chain multiplies in u64.
  if (dropRows({locations, prizes}).some((x) => x.prize.amountPerClaim > 0n && x.prize.amountPerClaim * BigInt(x.claimLimit) > U64_MAX)) {
    errors.push("The amount per claim times the claim limit is too large for one drop.");
  }

  const conditions = parseConditions(b.conditions);
  if (!conditions.ok) errors.push(...conditions.errors);
  // Every drop is for Christmas Coin holders.
  else if (conditions.value.hold === null) errors.push(HOLD_REQUIRED);

  if (errors.length > 0 || !conditions.ok) return {ok: false, errors};
  const first = prizes[0]!;
  return {
    ok: true,
    value: {
      tier,
      type: type as DropType,
      codeKind,
      title,
      opensAt: o as number,
      expiresAt: e as number,
      allowXMulti: b.allowXMulti === true && locations.length > 1,
      imageUrl: imageUrl ?? null,
      conditions: conditions.value,
      locations,
      prizes,
      mint: first.mint,
      amountPerClaim: first.amountPerClaim,
    },
  };
}

/** One prize's mint, amount and (for two or more) claims per place; problems go to `errors`. */
function parsePrize(p: Record<string, unknown>, n: number | null, imageUrl: string | null, errors: string[]): ValidPrize {
  const which = n === null ? "" : `Prize ${n}: `;
  // An NFT prize mints one NFT per claim into a collection made for it: no mint to name.
  const nftRaw = p.nft as {name?: unknown} | null | undefined;
  const nft = nftRaw === undefined || nftRaw === null ? null : {name: typeof nftRaw.name === "string" ? nftRaw.name.trim() : ""};
  if (nft !== null) {
    if (nft.name.length < 1 || nft.name.length > MAX_NFT_NAME) errors.push(`${which}Give the NFT a name of 1 to ${MAX_NFT_NAME} characters (each one is numbered after it).`);
    if (imageUrl === null) errors.push(`${which}An NFT drop needs a picture: it's the NFT's image.`);
    if (p.amountPerClaim !== "1") errors.push(`${which}An NFT drop gives one NFT per claim.`);
  }
  const raw = nft !== null ? "" : typeof p.mint === "string" ? p.mint.trim() : "";
  const mint = raw === "SOL" ? NATIVE_SOL.toBase58() : raw;
  if (nft === null && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) errors.push(`${which}That is not a token mint address.`);

  let amount = 0n;
  if (typeof p.amountPerClaim !== "string" || !/^[1-9]\d{0,19}$/.test(p.amountPerClaim) || BigInt(p.amountPerClaim) > U64_MAX) {
    errors.push(`${which}The amount per claim must be a whole number of the token's smallest units, above zero.`);
  } else amount = BigInt(p.amountPerClaim);

  let claimsPerPlace: number | null = null;
  if (n !== null) {
    if (!Number.isInteger(p.claims) || (p.claims as number) < 1 || (p.claims as number) > MAX_CLAIM_LIMIT) errors.push(`${which}Say how many claims it has at each place (1 to ${MAX_CLAIM_LIMIT.toLocaleString("en-US")}).`);
    else claimsPerPlace = p.claims as number;
  }
  return {mint, amountPerClaim: amount, nft, claimsPerPlace};
}

/** An NFT prize's "mint": no token, nothing to deposit, Metaplex Core as its program. */
const NFT_SCREENED: ScreenedMint = {tokenProgram: new PublicKey(MPL_CORE_ID), decimals: 0, fee: null, extensions: [], permanentDelegate: false, scaledUi: null};

async function screen(chain: ChainReads, mint: string, allowDelegate: (mint: string) => boolean): Promise<{ok: true; mint: ScreenedMint} | {ok: false; reason: string}> {
  if (mint === "") return {ok: true, mint: NFT_SCREENED};
  if (isNativeSol(mint)) return {ok: true, mint: SOL_SCREENED};
  const info = await chain.mint(new PublicKey(mint));
  if (info === null) return {ok: false, reason: "No token mint at that address."};
  return screenMint(info.owner, info.data, allowDelegate(mint));
}

/** A row's prize as building needs it, whether from a new request or the stored rows. */
interface PrizePlan {
  /** The mint the rows store: the collection for an NFT prize. */
  readonly mint: string;
  readonly amountPerClaim: bigint;
  readonly bufferPerClaim: bigint;
  readonly screened: ScreenedMint;
  readonly nft: boolean;
}

export interface Prepared {
  /** The drop's first place, as the public sees it. */
  readonly drop: ReturnType<typeof publicDrop>;
  readonly groupId: string;
  /** Every row of the drop (one per place and prize). */
  readonly drops: readonly {id: string; pubkey: string; place: number; asset: number; status: string}[];
  /** Base64, co-signed by the quote key, in order; empty once everything is on chain. */
  readonly transactions: readonly BuiltCreate[];
  /** The first of `transactions`, or null (single-transaction drops read this). */
  readonly transaction: string | null;
  readonly lastValidBlockHeight: number;
  /** Raw token units the wallet deposits per prize (in prize order; SOL prizes: lamports, besides buffers). */
  readonly deposits: readonly string[];
  /** The first prize's deposit. */
  readonly deposit: string;
  /** SOL the wallet needs besides network fees: every buffer, plus the deposits of SOL prizes. */
  readonly lamportsNeeded: string;
  readonly notes: readonly string[];
}

export interface CreateDeps {
  readonly store: DropsStore;
  readonly chain: ChainReads;
  /** The signed-in admin wallet, which funds the drop. */
  readonly creator: string;
  readonly nowSecs: number;
  readonly root: Buffer;
  readonly program: PublicKey;
  readonly quoteKey: Keypair;
  readonly allowDelegate: (mint: string) => boolean;
  /**
   * Christmas Coin's mint (`NEXT_PUBLIC_TOKEN_MINT`) when configured: a drop's hold condition must
   * name it. Null: any mint that checks out on chain as a token mint.
   */
  readonly coinMint: string | null;
  /** NFT drops: stores the picture and the NFTs' metadata permanently (Arweave). */
  readonly nftUpload?: (imageUrl: string, meta: NftMetadata) => Promise<{imageUri: string; metadataUri: string}>;
}

/** What the rows still to land need: per prize, the token deposit; overall, the SOL. */
function needs(rows: readonly DropRow[], plans: readonly PrizePlan[]) {
  const deposits = plans.map(() => 0n);
  let lamports = 0n;
  for (const r of rows) {
    const plan = plans[assetOf(r)];
    if (plan === undefined) continue;
    const total = BigInt(r.amountPerClaim) * BigInt(r.claimLimit);
    lamports += BigInt(r.bufferPerClaim) * BigInt(r.claimLimit);
    if (plan.nft) continue;
    if (isNativeSol(plan.mint)) {
      deposits[assetOf(r)]! += total;
      lamports += total;
    } else deposits[assetOf(r)]! += grossDeposit(total, plan.screened.fee);
  }
  return {deposits, lamports};
}

async function balanceProblem(deps: CreateDeps, creator: PublicKey, plans: readonly PrizePlan[], need: {deposits: bigint[]; lamports: bigint}): Promise<string | null> {
  for (const [i, plan] of plans.entries()) {
    if (plan.nft || isNativeSol(plan.mint) || need.deposits[i] === 0n) continue;
    const have = await deps.chain.balance(creator, new PublicKey(plan.mint), plan.screened.tokenProgram);
    const which = plans.length > 1 ? `prize ${i + 1}'s token` : "this token";
    if (have === null || have < need.deposits[i]!) return `This wallet holds ${have ?? 0n} of ${which} (raw units); the drop needs ${need.deposits[i]}.`;
  }
  const lamports = await deps.chain.lamports(creator);
  if (lamports !== null && lamports < need.lamports) return `This wallet holds ${Number(lamports) / 1e9} SOL; the drop needs ${Number(need.lamports) / 1e9} SOL plus network fees.`;
  return null;
}

/** The rows of a pending creation to rebuild, by `groupId` or one of its `dropId`s. */
async function findGroup(b: Record<string, unknown>, deps: CreateDeps): Promise<DropRow[] | null> {
  if (typeof b.groupId === "string" && b.groupId.length <= 64) {
    const rows = await deps.store.dropsByGroup(b.groupId);
    return rows.length > 0 ? rows : null;
  }
  if (typeof b.dropId === "string" && /^\d{1,20}$/.test(b.dropId)) {
    const one = await deps.store.getDrop(b.dropId);
    return one === null ? null : deps.store.dropsByGroup(one.groupId);
  }
  return null;
}

/** A new drop (body: the request), or a rebuild of a pending one (body: {groupId} or {dropId}). */
export async function prepareCreate(body: unknown, deps: CreateDeps): Promise<Outcome<Prepared>> {
  const config = await deps.chain.config();
  if (config === null) return bad(503, "The drops program isn't set up on chain yet.");
  if (config.paused) return bad(503, "New drops are paused on chain right now.");
  if (!config.quoteAuthority.equals(deps.quoteKey.publicKey)) return bad(503, "The server's quote key doesn't match the program's config. Check XMAS_DROPS_QUOTE_KEY.");
  const creator = new PublicKey(deps.creator);
  const b = (body ?? {}) as Record<string, unknown>;
  const notes: string[] = [];

  let rows: DropRow[];
  let plans: PrizePlan[];
  let nftRow: NftRow | null = null;
  if (typeof b.groupId === "string" || typeof b.dropId === "string") {
    const found = await findGroup(b, deps);
    if (found === null || found[0]!.creator !== deps.creator) return bad(404, "No such drop for this wallet.");
    rows = found;
    nftRow = await deps.store.getNft(rows[0]!.groupId);
    plans = [];
    for (const r of rows.filter((x) => x.place === rows[0]!.place).sort((x, y) => assetOf(x) - assetOf(y))) {
      const nft = r.tokenProgram === MPL_CORE_ID;
      const s = await screen(deps.chain, nft ? "" : r.mint, deps.allowDelegate);
      if (!s.ok) return bad(400, s.reason);
      if (s.mint.tokenProgram.toBase58() !== r.tokenProgram) return bad(409, "The token changed since this drop was set up. Start a new drop.");
      plans.push({mint: r.mint, amountPerClaim: BigInt(r.amountPerClaim), bufferPerClaim: BigInt(r.bufferPerClaim), screened: s.mint, nft});
    }
  } else {
    const v = validateDropRequest(body, deps.nowSecs);
    if (!v.ok) return bad(400, ...v.errors);
    const req = v.value;
    const screened: ScreenedMint[] = [];
    for (const [i, p] of req.prizes.entries()) {
      const s = await screen(deps.chain, p.nft !== null ? "" : p.mint, deps.allowDelegate);
      if (!s.ok) return bad(400, req.prizes.length > 1 ? `Prize ${i + 1}: ${s.reason}` : s.reason);
      screened.push(s.mint);
    }
    // The Christmas Coin hold condition: required, the configured coin when there is one, and a
    // real SPL or Token-2022 mint on chain.
    const hold = req.conditions.hold;
    if (hold === null) return bad(400, HOLD_REQUIRED);
    if (isNativeSol(hold.mint)) return bad(400, "The holder token must be Christmas Coin, not SOL.");
    if (deps.coinMint !== null && hold.mint !== deps.coinMint) return bad(400, `The holder token must be Christmas Coin (${deps.coinMint}).`);
    const h = await screen(deps.chain, hold.mint, () => true);
    if (!h.ok) return bad(400, `The Christmas Coin contract address didn't check out: ${h.reason}`);
    if (req.prizes.some((p) => p.nft === null && isNativeSol(p.mint) && p.amountPerClaim < MIN_SOL_PER_CLAIM)) return bad(400, "A SOL drop pays at least 0.001 SOL a claim.");
    const groupId = randomUUID();
    plans = req.prizes.map((p, i) => ({
      mint: p.mint,
      amountPerClaim: p.nft !== null ? 1n : p.amountPerClaim,
      bufferPerClaim: p.nft !== null ? NFT_BUFFER_PER_CLAIM : bufferPerClaim(screened[i]!),
      screened: screened[i]!,
      nft: p.nft !== null,
    }));
    const planned = dropRows(req);
    const ids = await freshDropIds(
      planned.length,
      (x) => deps.store.dropIdTaken(x),
      async (x) => (await deps.chain.existing(creator, [x]))[0] === true,
    );
    const draft = (collection: string | null): DropRow[] =>
      planned.map(({place, asset, location: l, claimLimit}, i) => {
        const id = ids[i]!.toString();
        const plan = plans[asset]!;
        return {
          id,
          groupId,
          place,
          ...(req.prizes.length > 1 ? {asset} : {}),
          pubkey: dropAddress(deps.program, creator, ids[i]!).toBase58(),
          creator: deps.creator,
          mint: plan.nft ? (collection ?? "") : plan.mint,
          tokenProgram: plan.screened.tokenProgram.toBase58(),
          tier: req.tier,
          type: req.type,
          codeKind: req.codeKind,
          title: req.title,
          lat: l.lat,
          lng: l.lng,
          radiusM: l.radiusM,
          country: l.country,
          amountPerClaim: plan.amountPerClaim.toString(),
          claimLimit,
          opensAt: req.opensAt,
          expiresAt: req.expiresAt,
          allowXMulti: req.allowXMulti,
          // The place's codes live on its lead row (prize 0).
          rotatingSecret: req.codeKind === "rotating" && asset === 0 ? sealCodeSecret(deps.root, id, newRotatingSecret()) : null,
          bufferPerClaim: plan.bufferPerClaim.toString(),
          status: "pending",
          imageUrl: req.imageUrl,
          createdAt: deps.nowSecs,
          updatedAt: deps.nowSecs,
        };
      });
    // Balances first, so a drop the wallet can't fund leaves no row behind.
    const problem = await balanceProblem(deps, creator, plans, needs(draft(null), plans));
    if (problem !== null) return bad(400, problem);

    // An NFT prize: its picture and metadata stored for good, and its collection's key, once.
    const nftPrize = req.prizes.find((p) => p.nft !== null);
    if (nftPrize?.nft) {
      if (deps.nftUpload === undefined || req.imageUrl === null) return bad(503, "NFT drops aren't set up here (the picture can't be stored permanently).");
      const up = await deps
        .nftUpload(req.imageUrl, {
          name: nftPrize.nft.name,
          description: `A Christmas Coin drop: ${req.title}. Claimed in person at a real place.`,
          attributes: [
            {trait_type: "Drop", value: req.title},
            {trait_type: "Places", value: String(req.locations.length)},
          ],
        })
        .catch(() => null);
      if (up === null) return bad(503, "The NFT's picture couldn't be stored just now. Try again.");
      const kp = Keypair.generate();
      nftRow = await deps.store.setNft({
        groupId,
        collection: kp.publicKey.toBase58(),
        collectionSecret: sealCollectionKey(deps.root, groupId, kp.secretKey),
        name: nftPrize.nft.name,
        imageUri: up.imageUri,
        metadataUri: up.metadataUri,
        createdAt: deps.nowSecs,
      });
      plans = plans.map((p) => (p.nft ? {...p, mint: nftRow!.collection} : p));
    }
    rows = draft(nftRow?.collection ?? null);
    if (!(await deps.store.insertDrops(rows))) return bad(409, "Those drop ids were just taken. Try again.");
    // The conditions, fixed from here on.
    if (hasConditions(req.conditions)) {
      await deps.store.setConditions(groupId, publicConditions(req.conditions), deps.nowSecs);
      if (req.conditions.allowlist !== null) await deps.store.addEligible(groupId, "allow", req.conditions.allowlist);
    }
    if (req.prizes.length > 1) notes.push("Each person chooses one of the prizes that still has claims left.");
    if (nftRow !== null) notes.push(`Each claim${req.prizes.length > 1 ? " that wins the NFT" : ""} mints "${nftRow.name} #1", "#2" and so on, straight to the claimer, in a collection owned by this wallet.`);
    if (req.conditions.hold?.mode === "snapshot") notes.push("Holders are counted when the drop goes live: only wallets holding enough then can claim.");
    if (req.conditions.allowlist !== null) notes.push(`Only the ${req.conditions.allowlist.length.toLocaleString("en-US")} wallets on the list can claim.`);
  }

  const lead = rows.find((r) => r.place === 0 && isLead(r)) ?? rows[0]!;
  if (lead.type === "location_only") notes.push("Location only drops stop casual and VPN cheating, but a determined spoofer could pass. Keep amounts sensible.");
  for (const plan of plans) {
    if (plan.screened.fee !== null) notes.push(`A token here charges a ${plan.screened.fee.bps / 100}% transfer fee: the deposit covers it, and claimers receive slightly less than the amount per claim.`);
    if (plan.screened.permanentDelegate) notes.push("A token here has an issuer-held permanent delegate (allowed for this listed mint): the issuer could move tokens out of the drop.");
    if (plan.screened.scaledUi !== null) notes.push("A token here shows a scaled amount in wallets (Scaled UI Amount): the displayed figure is the raw amount times the issuer's multiplier.");
  }

  const landed = await deps.chain.existing(creator, rows.map((r) => BigInt(r.id)));
  for (const [i, r] of rows.entries()) if (landed[i] && r.status === "pending") await deps.store.setDropStatus(r.id, "active", deps.nowSecs);
  const status = (r: DropRow, i: number) => (landed[i] && r.status === "pending" ? "active" : r.status);
  const drops = rows.map((r, i) => ({id: r.id, pubkey: r.pubkey, place: r.place, asset: assetOf(r), status: status(r, i)}));
  const leadIndex = rows.indexOf(lead);
  const shown = publicDrop({...lead, status: status(lead, leadIndex) as DropStatus}, 0);
  const todo = rows.filter((r, i) => !landed[i] && r.status === "pending");
  const need = needs(todo, plans);
  const done = (transactions: BuiltCreate[], lastValidBlockHeight: number): Outcome<Prepared> => ({
    ok: true,
    value: {
      drop: shown,
      groupId: lead.groupId,
      drops,
      transactions,
      transaction: transactions[0]?.transaction ?? null,
      lastValidBlockHeight,
      deposits: need.deposits.map(String),
      deposit: (need.deposits[0] ?? 0n).toString(),
      lamportsNeeded: need.lamports.toString(),
      notes,
    },
  });
  if (todo.length === 0) return done([], 0);
  if (lead.createdAt + REBUILD_SECS < deps.nowSecs) return bad(410, "This drop's set-up has lapsed. Start a new drop.");

  const {blockhash, lastValidBlockHeight} = await deps.chain.blockhash();
  const transactions: BuiltCreate[] = [];
  for (const [a, plan] of plans.entries()) {
    const mine = todo.filter((r) => assetOf(r) === a);
    if (mine.length === 0) continue;
    if (plan.nft && nftRow === null) return bad(503, "This NFT drop's collection is missing. Start a new drop.");
    transactions.push(
      ...buildCreateTransactions({
        program: deps.program,
        quoteKey: deps.quoteKey,
        creator,
        mintAddress: new PublicKey(plan.mint),
        mint: plan.screened,
        treasury: config.treasury,
        amountPerClaim: plan.amountPerClaim,
        opensAt: lead.opensAt,
        expiresAt: lead.expiresAt,
        bufferPerClaim: plan.bufferPerClaim,
        locations: mine.map((r) => ({dropId: BigInt(r.id), claimLimit: r.claimLimit})),
        blockhash,
        ...(plan.nft ? {nft: await nftArgs(nftRow!, rows.filter((r) => assetOf(r) === a), deps)} : {}),
      }),
    );
  }
  return done(transactions, lastValidBlockHeight);
}

/** The collection to sign with, and whether it still has to be made (it is, with the first places). */
async function nftArgs(n: NftRow, rows: readonly DropRow[], deps: Pick<CreateDeps, "chain" | "root">) {
  const secret = openCollectionKey(deps.root, n.groupId, n.collectionSecret);
  if (secret === null) throw new Error("the NFT collection's key couldn't be opened");
  const collection = Keypair.fromSecretKey(new Uint8Array(secret));
  const exists = (await deps.chain.mint(collection.publicKey)) !== null;
  const ordered = [...rows].sort((a, b) => a.place - b.place);
  return {
    collection,
    create: !exists,
    name: n.name,
    uri: n.metadataUri,
    maxSupply: ordered.reduce((sum, r) => sum + r.claimLimit, 0),
    delegates: ordered.map((r) => new PublicKey(r.pubkey)),
  };
}

/**
 * Activates the rows of a drop that landed; abandons the ones that never did, once ABANDON_SECS
 * have passed. Takes a drop id (any row of the creation) or {groupId}.
 */
export async function confirmDrop(
  idOrGroup: unknown,
  deps: {store: DropsStore; chain: Pick<ChainReads, "existing">; nowSecs: number},
): Promise<Outcome<{id: string; status: string; drops: {id: string; status: string}[]}>> {
  let rows: DropRow[] = [];
  if (typeof idOrGroup === "string" && /^\d{1,20}$/.test(idOrGroup)) {
    const one = await deps.store.getDrop(idOrGroup);
    if (one !== null) rows = await deps.store.dropsByGroup(one.groupId);
    if (one !== null && rows.length === 0) rows = [one];
  } else if (typeof idOrGroup === "object" && idOrGroup !== null && typeof (idOrGroup as {groupId?: unknown}).groupId === "string") {
    rows = await deps.store.dropsByGroup((idOrGroup as {groupId: string}).groupId);
  }
  if (rows.length === 0) return bad(404, "No such drop.");
  const open = rows.filter((r) => r.status === "pending" || r.status === "abandoned");
  const landed = open.length === 0 ? [] : await deps.chain.existing(new PublicKey(rows[0]!.creator), open.map((r) => BigInt(r.id)));
  const out: {id: string; status: string}[] = [];
  for (const r of rows) {
    let status: DropStatus = r.status;
    const i = open.indexOf(r);
    if (i >= 0) {
      if (landed[i]) status = "active";
      else if (r.status === "pending" && r.createdAt + ABANDON_SECS < deps.nowSecs) status = "abandoned";
      if (status !== r.status) await deps.store.setDropStatus(r.id, status, deps.nowSecs);
    }
    out.push({id: r.id, status});
  }
  const asked = typeof idOrGroup === "string" ? (out.find((d) => d.id === idOrGroup) ?? out[0]!) : out[0]!;
  return {ok: true, value: {id: asked.id, status: asked.status, drops: out}};
}
