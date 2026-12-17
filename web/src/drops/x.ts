/**
 * X as a real-person proof, optional for claimers. The X sign-in (X's own OAuth, sealed in an
 * HttpOnly cookie by `lib/x-session.ts`) holds the person's X token; here X is asked, with that
 * token, how old the account is and how many follow it.
 *
 * Verified = at least 30 days old and at least 10 followers. An X account that is signed in but not
 * verified simply does not count: the claim goes on under the without-X limits.
 */
export const X_MIN_AGE_SECS = 30 * 86_400;
export const X_MIN_FOLLOWERS = 10;

export interface XFacts {
  readonly id: string;
  readonly createdAt: number;
  readonly followers: number;
  /** The account's @handle, without the @. */
  readonly username?: string;
}

export type XStatus =
  | {readonly kind: "none"}
  | {readonly kind: "verified"; readonly id: string}
  | {readonly kind: "unverified"; readonly id: string; readonly why: string}
  | {readonly kind: "unavailable"; readonly reason: string};

export function judgeX(f: XFacts, nowSecs: number): XStatus {
  if (nowSecs - f.createdAt < X_MIN_AGE_SECS) return {kind: "unverified", id: f.id, why: "account younger than 30 days"};
  if (f.followers < X_MIN_FOLLOWERS) return {kind: "unverified", id: f.id, why: "fewer than 10 followers"};
  return {kind: "verified", id: f.id};
}

const cache = new Map<string, {at: number; facts: XFacts}>();

/** Asks X (`GET /2/users/me`) about the signed-in account. Cached an hour per account. */
export async function xFacts(token: string, sessionId: string, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<XFacts | {error: string}> {
  const hit = cache.get(sessionId);
  if (hit !== undefined && now - hit.at < 3_600_000) return hit.facts;
  try {
    const r = await fetchImpl("https://api.x.com/2/users/me?user.fields=created_at,public_metrics", {
      headers: {authorization: `Bearer ${token}`, accept: "application/json", "user-agent": "christmas-coin-drops"},
      signal: AbortSignal.timeout(8_000),
      cache: "no-store",
    });
    if (r.status !== 200) return {error: `X answered ${r.status}`};
    const b = (await r.json()) as {data?: {id?: unknown; username?: unknown; created_at?: unknown; public_metrics?: {followers_count?: unknown}}};
    const id = b.data?.id;
    const created = typeof b.data?.created_at === "string" ? Date.parse(b.data.created_at) : NaN;
    const followers = b.data?.public_metrics?.followers_count;
    if (typeof id !== "string" || id !== sessionId || Number.isNaN(created) || typeof followers !== "number") return {error: "X's answer was incomplete"};
    const facts = {id, createdAt: Math.floor(created / 1000), followers, ...(typeof b.data?.username === "string" ? {username: b.data.username} : {})};
    cache.set(sessionId, {at: now, facts});
    return facts;
  } catch {
    return {error: "X unreachable"};
  }
}
