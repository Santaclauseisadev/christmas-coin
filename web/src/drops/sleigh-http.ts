/** Glue for the `/api/sleigh` routes: the sleigh session and the live lookups a spawn or claim needs. */
import type {NextRequest} from "next/server";
import {walletFirstTx} from "./chain";
import type {DropsContext} from "./http";
import {claimerIp} from "./ip";
import {lookupNetwork} from "./network";
import {pickSpot} from "./overpass";
import {openSleighSession, SLEIGH_COOKIE, type SpawnDeps} from "./sleigh-flow";
import {holdFloorFor} from "./price";
import {tokenHolding} from "./snapshot";
import {tokenInfo} from "./token-info";
import {xFacts} from "./x";
import {openXSession, X_SESSION_COOKIE, xCookieSecret} from "@/lib/x-session";

/** The wallet of this browser's sleigh session, or null. */
export const sleighWallet = (request: NextRequest, root: Buffer): string | null => openSleighSession(root, request.cookies.get(SLEIGH_COOKIE)?.value, Math.floor(Date.now() / 1000));

export const SIGN_IN_SLEIGH = "Sign in with your wallet first.";

export function xSessionOf(request: NextRequest): {id: string; token: string} | null {
  const secret = xCookieSecret();
  const xs = secret === null ? null : openXSession(secret, request.cookies.get(X_SESSION_COOKIE)?.value);
  return xs === null ? null : {id: xs.id, token: xs.token};
}

function amountText(raw: string, decimals: number): string {
  const v = BigInt(raw);
  const unit = 10n ** BigInt(decimals);
  const frac = (v % unit).toString().padStart(decimals, "0").slice(0, 4).replace(/0+$/, "");
  return `${(v / unit).toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
}

/** Everything a spawn or claim reads from the outside world, live. */
export function sleighDeps(request: NextRequest, ctx: DropsContext): SpawnDeps {
  const conn = ctx.conn;
  return {
    store: ctx.store,
    nowMs: Date.now(),
    root: ctx.root,
    ip: claimerIp(request.headers),
    xSession: xSessionOf(request),
    network: (ip) => lookupNetwork(ip),
    xFacts: (token, id) => xFacts(token, id),
    walletFirstTx: (wallet, cutoff) => (conn === null ? Promise.resolve("error" as const) : walletFirstTx(conn, wallet, cutoff)),
    holding: (wallet, mint) => (conn === null ? Promise.resolve(null) : tokenHolding(conn, wallet, mint)),
    holdFloor: holdFloorFor(conn),
    holdLabel: async (mint, minimum) => {
      const t = conn === null ? null : await tokenInfo(conn, mint);
      return t?.ok ? `at least ${amountText(minimum, t.info.decimals)} ${t.info.symbol ?? "Christmas Coin"}` : `at least ${minimum} units of Christmas Coin`;
    },
    pickSpot: (origin, ring) => pickSpot(origin, ring),
    log: (line) => process.stderr.write(`${line}\n`),
  };
}
