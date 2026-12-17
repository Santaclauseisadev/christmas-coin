import type {NextRequest} from "next/server";
import {submitClaim} from "@/drops/claim";
import {walletFirstTx} from "@/drops/chain";
import {claimerIp} from "@/drops/ip";
import {dropsContext, json, readJson} from "@/drops/http";
import {lookupNetwork} from "@/drops/network";
import {relyingParty} from "@/drops/passkeys";
import {holdFloorFor} from "@/drops/price";
import {takeSnapshot, tokenHolding} from "@/drops/snapshot";
import {tokenInfo} from "@/drops/token-info";
import {xFacts} from "@/drops/x";
import {openXSession, X_SESSION_COOKIE, xCookieSecret} from "@/lib/x-session";

/** Raw units as a whole-token amount, for messages. */
function tokenAmountText(raw: string, decimals: number): string {
  const v = BigInt(raw);
  const unit = 10n ** BigInt(decimals);
  const frac = (v % unit).toString().padStart(decimals, "0").slice(0, 4).replace(/0+$/, "");
  return `${(v / unit).toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
}

/**
 * POST {message, signature, passkey?, readings, code?, prize?}: claim this place of a drop. Runs every check on the
 * server (see `drops/claim.ts` for the order and for exactly what is stored, and for how long) and,
 * if all pass, queues the claim for the payout worker.
 *
 *   message, signature  the "Sign in to claim Christmas Coin drop <id>." message from
 *                       /api/drops/auth/nonce, signed by the wallet (base64, base58 or 0x-hex)
 *   passkey             optional: a `navigator.credentials.get` result over /api/drops/passkey/challenge
 *   readings            [{lat, lng, accuracy, at}] x3, `at` the reading's own ms timestamp
 *   code                the code from the QR link's `#` (Location + code drops)
 *   prize               with several prizes at the place: the chosen prize's row id
 *
 * The X account, if any, comes from the sealed X sign-in cookie. Answers: 200 queued; 4xx refused with a plain reason; 503 `retry: true` when a check service is
 * down (nothing was used up).
 */
export async function POST(request: NextRequest, {params}: {params: Promise<{id: string}>}): Promise<Response> {
  const ctx = dropsContext(request);
  if (ctx instanceof Response) return ctx;
  const {id} = await params;
  const conn = ctx.conn;
  const xSecret = xCookieSecret();
  const xs = xSecret === null ? null : openXSession(xSecret, request.cookies.get(X_SESSION_COOKIE)?.value);
  const r = await submitClaim(id, await readJson(request), {
    store: ctx.store,
    nowMs: Date.now(),
    root: ctx.root,
    domain: ctx.domain,
    rp: relyingParty(ctx.origin),
    ip: claimerIp(request.headers),
    xSession: xs === null ? null : {id: xs.id, token: xs.token},
    network: (ip) => lookupNetwork(ip),
    xFacts: (token, xid) => xFacts(token, xid),
    walletFirstTx: (wallet, cutoff) => (conn === null ? Promise.resolve("error" as const) : walletFirstTx(conn, wallet, cutoff)),
    holding: (wallet, mint) => (conn === null ? Promise.resolve(null) : tokenHolding(conn, wallet, mint)),
    holdFloor: holdFloorFor(conn),
    takeSnapshot: (groupId) => (conn === null ? Promise.resolve() : takeSnapshot(ctx.store, conn, groupId, Math.floor(Date.now() / 1000))),
    holdLabel: async (mint, minimum) => {
      const t = conn === null ? null : await tokenInfo(conn, mint);
      return t?.ok ? `at least ${tokenAmountText(minimum, t.info.decimals)} ${t.info.symbol ?? `${mint.slice(0, 4)}…${mint.slice(-4)}`}` : `at least ${minimum} units of ${mint.slice(0, 4)}…`;
    },
    log: (line) => process.stderr.write(`${line}\n`),
  });
  return r.ok
    ? json({claimId: r.claimId, status: r.claimStatus, message: r.message, x: r.x, ...(r.prize ? {prize: r.prize} : {})})
    : json({error: r.message, retry: r.retry}, r.status);
}
