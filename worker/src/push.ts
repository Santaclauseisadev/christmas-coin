import {randomUUID} from "node:crypto";
import {hostname} from "node:os";
import webpush from "web-push";
import type {DropsStore, PushSub} from "./store.js";

/**
 * "Ping me when it lands": after a claim is paid, one Web Push message to every browser the
 * claiming wallet subscribed from (`drop_push_subs`, written by the web app).
 *
 * At most once per claim: the claim's `notified_at` is set before anything is sent, under its own
 * lock so two instances never ping together. Only claims paid within PING_WINDOW_SECS are pinged,
 * so turning pings on later does not flood people with old news. Subscriptions the push service
 * reports gone (404/410) are deleted.
 *
 * Env: XMAS_VAPID_PUBLIC_KEY, XMAS_VAPID_PRIVATE_KEY (both required to turn pings on) and
 * XMAS_VAPID_SUBJECT (a mailto: or https: contact; defaults to the site URL if set).
 */

export const PUSH_LOCK_NAME = "drops.push";
export const PUSH_LOCK_SECS = 5 * 60;
export const PING_WINDOW_SECS = 24 * 3_600;
export const PINGS_PER_RUN = 200;

/** The message the site's service worker receives (JSON). */
export interface PingPayload {
  readonly title: string;
  readonly body: string;
  /** Site-relative page to open on click. */
  readonly url: string;
  /** One notification per claim, even if delivered twice. */
  readonly tag: string;
  readonly claimId: string;
  readonly signature: string | null;
}

export interface Pusher {
  /** Sends one message; throws an error with `statusCode` on failure. */
  send(sub: PushSub, payload: string): Promise<void>;
}

export interface PushEnv {
  readonly publicKey: string;
  readonly privateKey: string;
  readonly subject: string;
}

export function loadPushEnv(env: NodeJS.ProcessEnv = process.env): PushEnv | null {
  const publicKey = (env["XMAS_VAPID_PUBLIC_KEY"] ?? "").trim();
  const privateKey = (env["XMAS_VAPID_PRIVATE_KEY"] ?? "").trim();
  if (publicKey === "" || privateKey === "") return null;
  const site = (env["NEXT_PUBLIC_SITE_URL"] ?? "").trim();
  const subject = (env["XMAS_VAPID_SUBJECT"] ?? "").trim() || (site.startsWith("https://") ? site : "mailto:noreply@example.com");
  return {publicKey, privateKey, subject};
}

export function webPusher(cfg: PushEnv): Pusher {
  // Throws on a malformed key pair here, at start, rather than on the first ping.
  webpush.setVapidDetails(cfg.subject, cfg.publicKey, cfg.privateKey);
  return {
    async send(sub, payload) {
      await webpush.sendNotification({endpoint: sub.endpoint, keys: {p256dh: sub.p256dh, auth: sub.auth}}, payload, {TTL: 6 * 3_600, urgency: "normal"});
    },
  };
}

export function pingPayload(p: {claimId: string; dropId: string; title: string; paidSig: string | null}): PingPayload {
  return {
    title: "Your Christmas drop landed",
    body: `${p.title}: the prize is in your wallet.`,
    url: `/d/${encodeURIComponent(p.dropId)}`,
    tag: `claim-${p.claimId}`,
    claimId: p.claimId,
    signature: p.paidSig,
  };
}

const statusOf = (e: unknown): number | null => {
  const s = (e as {statusCode?: unknown} | null)?.statusCode;
  return typeof s === "number" ? s : null;
};

export interface PushDeps {
  readonly store: DropsStore;
  readonly pusher: Pusher;
  readonly clock?: () => number;
  readonly limit?: number;
  readonly shouldStop?: () => boolean;
  readonly log?: (msg: string, fields?: Record<string, unknown>) => void;
}

export async function runPush(deps: PushDeps): Promise<string> {
  const {store, pusher} = deps;
  const clock = deps.clock ?? (() => Math.floor(Date.now() / 1000));
  const shouldStop = deps.shouldStop ?? (() => false);
  const log = deps.log ?? (() => undefined);
  if (!(await store.pushTablesExist())) return "no push subscriptions table yet (the web app creates it on first use)";

  const owner = `${hostname()}:${process.pid}:${randomUUID()}`;
  if (!(await store.lock(PUSH_LOCK_NAME, owner, clock(), clock() + PUSH_LOCK_SECS))) return "another instance is pinging; skipped";
  let pinged = 0;
  let sent = 0;
  let gone = 0;
  let failed = 0;
  try {
    const due = await store.pingsDue(clock() - PING_WINDOW_SECS, deps.limit ?? PINGS_PER_RUN);
    for (const p of due) {
      if (shouldStop()) break;
      if (!(await store.markNotified(p.claimId, clock()))) continue;
      pinged++;
      const payload = JSON.stringify(pingPayload(p));
      for (const sub of await store.pushSubs(p.wallet)) {
        try {
          await pusher.send(sub, payload);
          sent++;
        } catch (e) {
          const s = statusOf(e);
          if (s === 404 || s === 410) {
            await store.dropPushSub(sub.endpoint);
            gone++;
          } else {
            failed++;
            // The endpoint is a capability URL: log only its host.
            let host = "?";
            try {
              host = new URL(sub.endpoint).host;
            } catch {
              // keep "?"
            }
            log("push failed", {claim: p.claimId, host, status: s, error: String(e instanceof Error ? e.message : e).slice(0, 200)});
          }
        }
      }
    }
    return pinged === 0 ? "nothing to ping" : `pinged ${pinged} claim(s): ${sent} sent, ${gone} subscription(s) gone, ${failed} failed`;
  } finally {
    await store.unlock(PUSH_LOCK_NAME, owner).catch(() => undefined);
  }
}
