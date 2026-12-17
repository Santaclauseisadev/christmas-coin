/**
 * Wallet sign-in (check 2): a Sign In With Solana message the server writes, with a single-use
 * nonce, signed by the wallet. No transaction and no SOL.
 *
 *   - To claim: "Sign in to claim Christmas Coin drop <id>." Bound to that one drop, spent by that
 *     claim.
 *   - To manage: "Sign in to manage Christmas Coin drops." Turns into a sealed session cookie for
 *     the admin endpoints (the wallet must also be on `XMAS_ADMIN_WALLETS`, checked on every call).
 *
 * Every verified sign-in also records the wallet's first sight here (the wallet-age clock).
 */
import {createPublicKey, randomBytes, verify as verifyEd25519} from "node:crypto";
import {PublicKey} from "@solana/web3.js";
import {base58Decode} from "@/lib/base58";
import {createSiwsMessage, parseSiwsMessage} from "@/lib/siws";
import {seal, unseal} from "./crypto";
import type {DropsStore} from "./store";

export const NONCE_TTL_SECS = 10 * 60;
export const SESSION_COOKIE = "xmas_drops";
export const SESSION_SECS = 7 * 86_400;

export type SignInPurpose = "claim" | "manage" | "sleigh";

export const claimStatement = (dropId: string) => `Sign in to claim Christmas Coin drop ${dropId}.`;
export const MANAGE_STATEMENT = "Sign in to manage Christmas Coin drops.";
/** Opens a sleigh session (asking for and following a sleigh drop). */
export const SLEIGH_STATEMENT = "Sign in to find Christmas Coin sleigh drops.";
/** Claims one sleigh drop (spent by that claim). */
export const sleighClaimStatement = (spawnId: string) => `Sign in to claim Christmas Coin sleigh drop ${spawnId}.`;

/** The statement a nonce's message carries: a sleigh claim (`spawnId`), a drop claim, managing, or a sleigh session. */
function statementFor(purpose: SignInPurpose, dropId: string | undefined, spawnId: string | undefined): string {
  if (purpose === "claim") return spawnId !== undefined ? sleighClaimStatement(spawnId) : claimStatement(dropId ?? "");
  return purpose === "sleigh" ? SLEIGH_STATEMENT : MANAGE_STATEMENT;
}

export function parseWallet(text: unknown): string | null {
  if (typeof text !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(text)) return null;
  try {
    return new PublicKey(text).toBase58();
  } catch {
    return null;
  }
}

/** The subject of a nonce issued before the wallet is known (a one-tap sign-in connects and signs at once). */
export const ANY_WALLET = "*";

export interface OneTapFields {
  readonly domain: string;
  readonly statement: string;
  readonly uri: string;
  readonly version: "1";
  readonly nonce: string;
  readonly issuedAt: string;
  readonly expirationTime: string;
}

/**
 * The fields of a one-tap sign-in (Wallet Standard `solana:signIn`): the wallet connects, writes the
 * SIWS message from these and signs it, so the address isn't known when the nonce is issued. The
 * signature still binds the message to the wallet, and the nonce is spent on first use.
 */
export async function issueOneTapSignIn(store: DropsStore, args: {purpose: SignInPurpose; dropId?: string | undefined; spawnId?: string | undefined; domain: string; origin: string; now: number}): Promise<OneTapFields> {
  const nonce = randomBytes(12).toString("hex");
  const expiresAt = args.now + NONCE_TTL_SECS;
  await store.issueNonce(nonce, `signin:${args.purpose}`, ANY_WALLET, expiresAt);
  return {
    domain: args.domain,
    statement: statementFor(args.purpose, args.dropId, args.spawnId),
    uri: args.origin,
    version: "1",
    nonce,
    issuedAt: new Date(args.now * 1000).toISOString(),
    expirationTime: new Date(expiresAt * 1000).toISOString(),
  };
}

/** A fresh nonce and the exact message for the wallet to sign. */
export async function issueSignIn(
  store: DropsStore,
  args: {wallet: string; purpose: SignInPurpose; dropId?: string | undefined; spawnId?: string | undefined; domain: string; origin: string; now: number},
): Promise<{message: string; nonce: string; expiresAt: number}> {
  const nonce = randomBytes(12).toString("hex");
  const expiresAt = args.now + NONCE_TTL_SECS;
  await store.issueNonce(nonce, `signin:${args.purpose}`, args.wallet, expiresAt);
  const message = createSiwsMessage({
    domain: args.domain,
    address: args.wallet,
    statement: statementFor(args.purpose, args.dropId, args.spawnId),
    uri: args.origin,
    // No "Chain ID" line: a wallet set to another network refuses one, and nothing checks it (the
    // domain, statement, nonce and expiry are what bind the sign-in).
    nonce,
    issuedAt: new Date(args.now * 1000),
    expirationTime: new Date(expiresAt * 1000),
  });
  return {message, nonce, expiresAt};
}

/**
 * A wallet signature as 0x-hex, base64 or base58: every 64-byte reading of it. An 86-character
 * string can be both base64 and base58, so each reading is tried against the message.
 */
export function parseSignatures(text: unknown): Buffer[] {
  if (typeof text !== "string" || text.length > 200) return [];
  const t = text.trim();
  if (/^0x[0-9a-fA-F]{128}$/.test(t)) return [Buffer.from(t.slice(2), "hex")];
  const out: Buffer[] = [];
  if (/^[A-Za-z0-9+/_-]{86}={0,2}$/.test(t)) out.push(Buffer.from(t.replace(/-/g, "+").replace(/_/g, "/"), "base64"));
  const d = base58Decode(t);
  if (d !== null) out.push(Buffer.from(d));
  return out.filter((b) => b.length === 64);
}

/** DER prefix that turns a raw 32-byte Ed25519 public key into the SPKI form Node reads. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** Plain Ed25519 over the message's UTF-8 bytes, by the wallet's key. */
export function verifySolanaSignature(message: string, signature: Buffer, wallet: string): boolean {
  if (signature.length !== 64) return false;
  try {
    const key = createPublicKey({key: Buffer.concat([ED25519_SPKI_PREFIX, new PublicKey(wallet).toBuffer()]), format: "der", type: "spki"});
    return verifyEd25519(null, Buffer.from(message, "utf8"), key, signature);
  } catch {
    return false;
  }
}

export type SignInOutcome = {ok: true; wallet: string} | {ok: false; reason: string};

/**
 * Checks a signed sign-in message: this site's domain, the expected statement, unexpired, a valid
 * Ed25519 signature by the address in the message, and a nonce issued to that wallet (or to any
 * wallet, for one-tap) for this purpose, spent now (after the signature checks out, so garbage
 * cannot burn a nonce).
 */
export async function verifySignIn(
  store: DropsStore,
  args: {message: unknown; signature: unknown; purpose: SignInPurpose; statement: string; domain: string; now: number},
): Promise<SignInOutcome> {
  if (typeof args.message !== "string" || args.message.length > 2_000) return {ok: false, reason: "Sign in with your wallet first."};
  const sigs = parseSignatures(args.signature);
  const m = parseSiwsMessage(args.message);
  const wallet = parseWallet(m.address);
  if (sigs.length === 0 || wallet === null || !m.nonce || !m.domain) return {ok: false, reason: "That sign-in didn't check out. Sign in again."};
  if (m.domain !== args.domain) return {ok: false, reason: "That sign-in was for a different site. Sign in again."};
  if (m.statement !== args.statement) return {ok: false, reason: "That sign-in was for something else. Sign in again."};
  const expires = m.expirationTime ? Math.floor(m.expirationTime.getTime() / 1000) : 0;
  const issued = m.issuedAt ? Math.floor(m.issuedAt.getTime() / 1000) : Infinity;
  if (expires < args.now || issued > args.now + 60) return {ok: false, reason: "That sign-in has expired. Sign in again."};
  const message = args.message;
  if (!sigs.some((sig) => verifySolanaSignature(message, sig, wallet))) return {ok: false, reason: "That sign-in didn't check out. Sign in again."};
  const spent =
    (await store.consumeNonce(m.nonce, `signin:${args.purpose}`, wallet, args.now)) || (await store.consumeNonce(m.nonce, `signin:${args.purpose}`, ANY_WALLET, args.now));
  if (!spent) return {ok: false, reason: "That sign-in was already used or has expired. Sign in again."};
  await store.touchWallet(wallet, args.now);
  return {ok: true, wallet};
}

export interface DropsSession {
  readonly wallet: string;
  readonly exp: number;
}

export function sealSession(root: Buffer, s: DropsSession): string {
  return seal(root, "xmas-drops-session", Buffer.from(JSON.stringify(s), "utf8"));
}

export function openSession(root: Buffer, value: string | undefined, now: number): DropsSession | null {
  if (!value) return null;
  const raw = unseal(root, "xmas-drops-session", value);
  if (raw === null) return null;
  try {
    const s = JSON.parse(raw.toString("utf8")) as DropsSession;
    return typeof s.wallet === "string" && typeof s.exp === "number" && s.exp > now ? {wallet: s.wallet, exp: s.exp} : null;
  } catch {
    return null;
  }
}

export const cookieOptions = (maxAge: number) => ({httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax" as const, path: "/", maxAge});
