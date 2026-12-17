import {createCipheriv, createDecipheriv, createHash, randomBytes} from "node:crypto";
import {dropsRootSecret} from "@/drops/config";

/**
 * The X sign-in a claimer uses to verify an X account, held in one HttpOnly cookie.
 *
 * X sign-in is X's own OAuth 2.0 flow with PKCE (`lib/x-oauth.ts`): `/api/x/callback` swaps X's code
 * for the user's access token, asks X whose it is and seals it here. The cookie carries the token encrypted (AES-256-GCM) under a key derived from
 * the drops root secret with its own label, so page scripts never see the token: it leaves the
 * server only to X itself. It lasts an hour, well inside X's two-hour token lifetime; signing in
 * again is one click.
 */

export const X_SESSION_COOKIE = "xmas_x";
export const X_SESSION_SECONDS = 3_600;

export interface XSession {
  readonly token: string;
  readonly id: string;
  readonly username: string;
  readonly exp: number;
}

/** What seals the X sign-in cookie: derived from the drops root secret; null without one. */
export function xCookieSecret(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  const root = dropsRootSecret(env);
  return root === null ? null : createHash("sha256").update("xmas-x-cookie-from-drops:").update(root).digest("hex");
}

const keyOf = (secret: string) => createHash("sha256").update(`xmas-x-session:${secret}`).digest();

export function sealXSession(secret: string, s: XSession): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyOf(secret), iv);
  const body = Buffer.concat([c.update(JSON.stringify(s), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64url");
}

/** The session in a cookie value, or null when it is missing, tampered with, or expired. */
export function openXSession(secret: string, value: string | undefined, now = Math.floor(Date.now() / 1000)): XSession | null {
  if (!value) return null;
  try {
    const raw = Buffer.from(value, "base64url");
    if (raw.length < 29) return null;
    const d = createDecipheriv("aes-256-gcm", keyOf(secret), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    const s = JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8")) as XSession;
    return typeof s.token === "string" && typeof s.id === "string" && typeof s.username === "string" && s.exp > now ? s : null;
  } catch {
    return null;
  }
}

/**
 * Whose X token this is (`GET /2/users/me`). X's API is metered and rate limited, so a 429 or an
 * unavailable API is a clear refusal, never a session: nothing can be claimed with an account
 * nobody could confirm.
 */
export async function xAccountOf(token: string, fetchImpl: typeof fetch = fetch): Promise<{ok: true; id: string; username: string} | {ok: false; status: number; error: string}> {
  try {
    const r = await fetchImpl("https://api.x.com/2/users/me", {
      headers: {authorization: `Bearer ${token}`, accept: "application/json", "user-agent": "christmas-coin-drops"},
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
    if (r.status === 401) return {ok: false, status: 401, error: "X did not accept that sign-in. Sign in again."};
    if (r.status === 429) return {ok: false, status: 429, error: "X is limiting requests right now. Try again in a few minutes."};
    if (r.status !== 200) return {ok: false, status: 503, error: "X could not confirm your account right now. Try again later."};
    const u = (await r.json()) as {data?: {id?: unknown; username?: unknown}};
    const id = u.data?.id;
    const username = u.data?.username;
    if (typeof id !== "string" || !/^[1-9][0-9]{0,19}$/.test(id) || BigInt(id) >= 1n << 64n || typeof username !== "string") {
      return {ok: false, status: 503, error: "X did not say which account this is. Sign in again."};
    }
    return {ok: true, id, username};
  } catch {
    return {ok: false, status: 503, error: "X could not be reached. Try again."};
  }
}
