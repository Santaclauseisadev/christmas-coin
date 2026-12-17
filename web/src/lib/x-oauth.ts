import {createCipheriv, createDecipheriv, createHash, randomBytes} from "node:crypto";

/**
 * "Verify with X": X's own OAuth 2.0 sign-in with PKCE, no third party in between.
 *
 * The claim page first asks `/api/x/start` for X's authorize link and shows it as a plain link, so
 * a tap on a phone goes straight to x.com (the X app opens where it's installed). The state and the
 * PKCE verifier wait in a sealed HttpOnly cookie. X sends the person back to `/api/x/callback`,
 * which checks the state, swaps the code for the user's token, asks X whose account it is and seals
 * the token in the `xmas_x` session cookie (`lib/x-session.ts`) that claims read.
 *
 * Needs the site's X app OAuth 2.0 client: `X_CLIENT_ID`, and `X_CLIENT_SECRET` for a confidential
 * ("Web App") client, with `<site>/api/x/callback` registered as a callback URL in X's developer
 * portal. Without `X_CLIENT_ID` X verification is off and the button says so.
 */

export const X_OAUTH_COOKIE = "xmas_x_oauth";
/** The sign-in has this long to come back. */
export const X_OAUTH_SECONDS = 15 * 60;
export const X_AUTHORIZE_URL = "https://x.com/i/oauth2/authorize";
export const X_TOKEN_URL = "https://api.x.com/2/oauth2/token";
export const X_CALLBACK_PATH = "/api/x/callback";
/** Reading the account (who it is, its age, its followers) is all a claim needs. */
export const X_SCOPES = "tweet.read users.read";

export function xOAuthClient(env: Readonly<Record<string, string | undefined>> = process.env): {id: string; secret: string | null} | null {
  const id = env.X_CLIENT_ID?.trim();
  if (!id) return null;
  return {id, secret: env.X_CLIENT_SECRET?.trim() || null};
}

export interface XOAuthState {
  readonly state: string;
  readonly verifier: string;
  /** Where to send the person afterwards: a path on this site. */
  readonly back: string;
  readonly exp: number;
}

const keyOf = (secret: string) => createHash("sha256").update(`xmas-x-oauth:${secret}`).digest();

export function sealOAuthState(secret: string, s: XOAuthState): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyOf(secret), iv);
  const body = Buffer.concat([c.update(JSON.stringify(s), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64url");
}

export function openOAuthState(secret: string, value: string | undefined, now = Math.floor(Date.now() / 1000)): XOAuthState | null {
  if (!value) return null;
  try {
    const raw = Buffer.from(value, "base64url");
    if (raw.length < 29) return null;
    const d = createDecipheriv("aes-256-gcm", keyOf(secret), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    const s = JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8")) as XOAuthState;
    return typeof s.state === "string" && typeof s.verifier === "string" && typeof s.back === "string" && s.exp > now ? s : null;
  } catch {
    return null;
  }
}

/** Only a path on this site, never another site (no open redirect). */
export function safeBack(v: unknown): string {
  return typeof v === "string" && /^\/(?!\/)[^\s\\]*$/.test(v) && v.length < 500 ? v : "/";
}

/** A fresh state and PKCE pair, and X's authorize link for them. */
export function startXOAuth(client: {id: string}, redirectUri: string, back: string): {url: string; state: XOAuthState} {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(16).toString("base64url");
  const q = new URLSearchParams({
    response_type: "code",
    client_id: client.id,
    redirect_uri: redirectUri,
    scope: X_SCOPES,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  return {url: `${X_AUTHORIZE_URL}?${q}`, state: {state, verifier, back: safeBack(back), exp: Math.floor(Date.now() / 1000) + X_OAUTH_SECONDS}};
}

/** Swaps the code X sent back for the person's access token. */
export async function exchangeXCode(
  client: {id: string; secret: string | null},
  code: string,
  verifier: string,
  redirectUri: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ok: true; token: string} | {ok: false; reason: string}> {
  const body = new URLSearchParams({grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier, client_id: client.id});
  const headers: Record<string, string> = {"content-type": "application/x-www-form-urlencoded", accept: "application/json"};
  if (client.secret !== null) headers.authorization = `Basic ${Buffer.from(`${client.id}:${client.secret}`).toString("base64")}`;
  try {
    const r = await fetchImpl(X_TOKEN_URL, {method: "POST", headers, body, signal: AbortSignal.timeout(10_000), cache: "no-store"});
    const b = (await r.json().catch(() => null)) as {access_token?: unknown; error?: unknown} | null;
    if (!r.ok || typeof b?.access_token !== "string") return {ok: false, reason: typeof b?.error === "string" ? b.error : `token ${r.status}`};
    return {ok: true, token: b.access_token};
  } catch {
    return {ok: false, reason: "X could not be reached"};
  }
}
