/**
 * Server configuration for drops, read from the environment on every call (never at build time),
 * so a build needs none of it and tests can stub it.
 *
 *   XMAS_DROPS_PROGRAM_ID        the `xmas_drops` program. Unset: every drops route answers 503.
 *   XMAS_DROPS_QUOTE_KEY         secret key (base58 or a JSON byte array) that co-signs every
 *                                `create_drop`. Never logged.
 *   XMAS_DROPS_SECRET            root secret for session cookies, IP hashes and the sealed
 *                                rotating-code secrets. Unset: derived from the quote key (so
 *                                rotating that key would also break live rotating codes).
 *   XMAS_ADMIN_WALLETS           comma-separated wallets allowed to create and manage drops.
 *   XMAS_ALLOWED_DELEGATE_MINTS  comma-separated mints accepted despite a permanent delegate.
 *   PROXYCHECK_API_KEY           proxycheck.io, required for claims.
 *   IPAPI_IS_API_KEY             ipapi.is, an optional second opinion.
 *   SOLANA_RPC_URL               the RPC the server reads and sends through.
 *   NEXT_PUBLIC_SITE_URL         the public origin (QR links, sign-in domain, passkeys).
 */
import {createHash} from "node:crypto";
import {Keypair, PublicKey} from "@solana/web3.js";
import {parseSolanaSecret} from "@/lib/base58";

export type Env = Readonly<Record<string, string | undefined>>;

export function dropsProgramId(env: Env = process.env): PublicKey | null {
  const id = env.XMAS_DROPS_PROGRAM_ID?.trim();
  if (!id) return null;
  try {
    return new PublicKey(id);
  } catch {
    return null;
  }
}

/** The quote authority, or null when unset or malformed (a bad key reads as no key). */
export function quoteKeypair(env: Env = process.env): Keypair | null {
  const secret = parseSolanaSecret(env.XMAS_DROPS_QUOTE_KEY);
  if (secret === null) return null;
  try {
    return Keypair.fromSecretKey(secret);
  } catch {
    return null;
  }
}

/** The 32-byte root secret the session, IP-hash and code-sealing keys come from. */
export function dropsRootSecret(env: Env = process.env): Buffer | null {
  const explicit = env.XMAS_DROPS_SECRET?.trim();
  if (explicit) return createHash("sha256").update(`xmas-drops-root:${explicit}`).digest();
  const quote = parseSolanaSecret(env.XMAS_DROPS_QUOTE_KEY);
  if (quote === null) return null;
  return createHash("sha256").update("xmas-drops-root-from-quote:").update(quote).digest();
}

export function solanaRpcUrl(env: Env = process.env): string | null {
  return env.SOLANA_RPC_URL?.trim() || null;
}

function walletList(text: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const part of (text ?? "").split(/[\s,]+/)) {
    if (part === "") continue;
    try {
      out.add(new PublicKey(part).toBase58());
    } catch {
      // A malformed entry is ignored rather than trusted.
    }
  }
  return out;
}

/** The team: wallets that may create and manage drops. Empty means nobody can. */
export const adminWallets = (env: Env = process.env): Set<string> => walletList(env.XMAS_ADMIN_WALLETS);
export const isAdmin = (wallet: string, env: Env = process.env): boolean => adminWallets(env).has(wallet);

/** Mints the team accepts although they carry a permanent delegate (tokenized stocks, say). */
export const allowedDelegateMints = (env: Env = process.env): Set<string> => walletList(env.XMAS_ALLOWED_DELEGATE_MINTS);

/** The public site origin, for QR links and passkeys: the configured one, else the request's. */
export function siteOriginFor(request: Request, env: Env = process.env): string {
  return (env.NEXT_PUBLIC_SITE_URL?.trim() || new URL(request.url).origin).replace(/\/+$/, "");
}

/**
 * The domain sign-in messages must name. Behind a proxy the request may carry an internal host,
 * and wallets warn about a message whose domain is not the page's, so the public URL wins.
 */
export function signInDomain(request: Request, env: Env = process.env): string {
  const site = env.NEXT_PUBLIC_SITE_URL?.trim();
  return site ? new URL(site).host : new URL(request.url).host;
}

/** What a route answers when drops are not configured here. */
export const DROPS_OFF = "Drops aren't switched on here yet.";
