/**
 * Shared glue for the `/api/drops` routes: the configured pieces, the admin session, and the live
 * chain reads. Missing configuration is reported here, at request time, never at build time.
 */
import {PublicKey, type Connection} from "@solana/web3.js";
import type {NextRequest} from "next/server";
import {openSession, SESSION_COOKIE} from "./auth";
import {DESK_COOKIE, openDesk, storedPassword} from "./desk";
import {dropsConnection, dropsOnChain, readDropsConfig} from "./chain";
import {DROPS_OFF, dropsProgramId, dropsRootSecret, isAdmin, signInDomain, siteOriginFor, solanaRpcUrl} from "./config";
import type {ChainReads} from "./create";
import {ataOf} from "./program";
import {getDropsStore, type DropRow, type DropsStore} from "./store";

export function json(body: unknown, status = 200): Response {
  return Response.json(body, {status, headers: {"cache-control": "no-store"}});
}

export const nowSecs = () => Math.floor(Date.now() / 1000);

export interface DropsContext {
  readonly store: DropsStore;
  readonly root: Buffer;
  readonly program: PublicKey;
  readonly conn: Connection | null;
  readonly domain: string;
  readonly origin: string;
}

/** Everything a route needs, or the response saying drops are off here. */
export function dropsContext(request: Request): DropsContext | Response {
  const store = getDropsStore();
  const root = dropsRootSecret();
  const program = dropsProgramId();
  if (store === null || root === null || program === null) return json({error: DROPS_OFF}, 503);
  return {store, root, program, conn: dropsConnection(solanaRpcUrl()), domain: signInDomain(request), origin: siteOriginFor(request)};
}

export const SIGN_IN_FIRST = "Sign in with an admin wallet first.";
export const NOT_ADMIN = "This wallet isn't on the team's admin list.";

/** The signed-in wallet (any wallet with a valid session), or null. */
export function sessionWallet(request: NextRequest, root: Buffer): string | null {
  return openSession(root, request.cookies.get(SESSION_COOKIE)?.value, nowSecs())?.wallet ?? null;
}

/** The signed-in admin, or the response to send (the admin list is read on every call). */
export function adminWallet(request: NextRequest, ctx: DropsContext): string | Response {
  const wallet = sessionWallet(request, ctx.root);
  if (wallet === null) return json({error: SIGN_IN_FIRST}, 401);
  if (!isAdmin(wallet)) return json({error: NOT_ADMIN}, 403);
  return wallet;
}

/** Who is using the desk: "desk" for the password. */
export const DESK_ACTOR = "desk";

/**
 * For the desk's view-and-manage calls (overview, drops list, claim reviews, sleigh settings): a
 * signed-in admin wallet, or the desk password's session ("desk"). Never for anything that signs or
 * moves funds: those use `adminWallet`.
 */
export async function deskActor(request: NextRequest, ctx: DropsContext): Promise<string | Response> {
  const wallet = sessionWallet(request, ctx.root);
  if (wallet !== null && isAdmin(wallet)) return wallet;
  if (openDesk(ctx.root, request.cookies.get(DESK_COOKIE)?.value, await storedPassword(ctx.store), nowSecs())) return DESK_ACTOR;
  if (wallet !== null) return json({error: NOT_ADMIN}, 403);
  return json({error: "Open the admin desk with the password, or sign in with an admin wallet."}, 401);
}

/** The drop `id` for the desk (`deskActor`); otherwise the response to send. */
export async function deskDrop(request: NextRequest, ctx: DropsContext, id: string): Promise<{drop: DropRow; wallet: string} | Response> {
  const wallet = await deskActor(request, ctx);
  if (wallet instanceof Response) return wallet;
  const drop = /^\d{1,20}$/.test(id) ? await ctx.store.getDrop(id) : null;
  if (drop === null) return json({error: "No such drop."}, 404);
  return {drop, wallet};
}

/** The drop `id` for a signed-in admin; otherwise the response to send. */
export async function adminDrop(request: NextRequest, ctx: DropsContext, id: string): Promise<{drop: DropRow; wallet: string} | Response> {
  const wallet = adminWallet(request, ctx);
  if (wallet instanceof Response) return wallet;
  const drop = /^\d{1,20}$/.test(id) ? await ctx.store.getDrop(id) : null;
  if (drop === null) return json({error: "No such drop."}, 404);
  return {drop, wallet};
}

/** On-chain actions (end early, close) must be signed by the wallet that funded the drop. */
export function fundedBy(drop: DropRow, wallet: string): Response | null {
  return drop.creator === wallet ? null : json({error: `Only the wallet that funded this drop (${drop.creator.slice(0, 4)}…${drop.creator.slice(-4)}) can sign this. Sign in with it.`}, 403);
}

export function liveChainReads(conn: Connection, program: PublicKey): ChainReads {
  return {
    config: () => readDropsConfig(conn, program),
    mint: async (address) => {
      const info = await conn.getAccountInfo(address);
      return info === null ? null : {owner: info.owner, data: Buffer.from(info.data)};
    },
    balance: async (owner, mint, tokenProgram) => {
      try {
        const b = await conn.getTokenAccountBalance(ataOf(owner, mint, tokenProgram));
        return BigInt(b.value.amount);
      } catch {
        return null;
      }
    },
    existing: (creator, ids) => dropsOnChain(conn, program, creator, ids),
    lamports: async (owner) => {
      try {
        return BigInt(await conn.getBalance(owner, "confirmed"));
      } catch {
        return null;
      }
    },
    blockhash: () => conn.getLatestBlockhash("confirmed"),
  };
}

/** Whether a pending drop has landed on chain; false when unknown. */
export async function landed(ctx: DropsContext, drop: DropRow): Promise<boolean> {
  if (ctx.conn === null) return false;
  return (await dropsOnChain(ctx.conn, ctx.program, new PublicKey(drop.creator), [BigInt(drop.id)]).catch(() => [false]))[0] === true;
}

export async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

const buckets = new Map<string, number[]>();

/** A small per-IP limiter for routes that write a nonce or challenge for anyone who asks (memory, per instance). */
export function allowIp(bucket: string, ip: string | null, perHour: number, now = Date.now()): boolean {
  const k = `${bucket}:${ip ?? "unknown"}`;
  const kept = (buckets.get(k) ?? []).filter((t) => t > now - 3_600_000);
  if (kept.length >= perHour) {
    buckets.set(k, kept);
    return false;
  }
  kept.push(now);
  buckets.set(k, kept);
  if (buckets.size > 100_000) buckets.clear();
  return true;
}

export const TOO_MANY = "Too many requests from here. Try again later.";

/** Only this site's pages may post to state-changing routes that rely on the session cookie. */
export function sameSite(request: Request, origin: string): boolean {
  const o = request.headers.get("origin");
  return o === null || o === origin || o === new URL(request.url).origin;
}

export const NOT_THIS_SITE = "Not from this site.";
