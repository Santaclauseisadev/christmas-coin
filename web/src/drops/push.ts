/**
 * "Ping me when it lands": a browser's Web Push subscription, kept per claiming wallet in
 * `drop_push_subs`. The payout worker sends one message per paid claim (it holds the private VAPID
 * key); the site only stores subscriptions and hands browsers the public key.
 */

export interface PushSubscriptionInput {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
}

/** A `PushSubscription.toJSON()` from the browser, checked; null when malformed. */
export function parsePushSubscription(raw: unknown): PushSubscriptionInput | null {
  const s = raw as {endpoint?: unknown; keys?: {p256dh?: unknown; auth?: unknown}} | null;
  if (s === null || typeof s !== "object" || typeof s.endpoint !== "string" || s.endpoint.length > 1_000) return null;
  let url: URL;
  try {
    url = new URL(s.endpoint);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const p256dh = s.keys?.p256dh;
  const auth = s.keys?.auth;
  if (typeof p256dh !== "string" || !/^[A-Za-z0-9_-]{80,100}={0,2}$/.test(p256dh)) return null;
  if (typeof auth !== "string" || !/^[A-Za-z0-9_-]{16,32}={0,2}$/.test(auth)) return null;
  return {endpoint: s.endpoint, p256dh, auth};
}

/** The public VAPID key browsers subscribe with (it must match the worker's XMAS_VAPID_PUBLIC_KEY); null turns the opt-in off. */
export function vapidPublicKey(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  return env.NEXT_PUBLIC_VAPID_PUBLIC_KEY?.trim() || env.XMAS_VAPID_PUBLIC_KEY?.trim() || null;
}
