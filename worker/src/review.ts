import type {DueClaim, ReviewClaim} from "./store.js";

/**
 * The payout review ("check 12"): before paying, look at the queue as a whole for organised
 * farming that passes every per-claim check on the site. Pure: the worker loads the claims and the
 * funders, this decides.
 *
 * It only ever **holds** a claim, never rejects one: each rule can also fire on an honest crowd,
 * and the team decides which it was on the admin dashboard (release or reject). A claim the team
 * released is never held again by these rules.
 *
 * Rules, per place (one on-chain `Drop`) unless said otherwise. Counts include every live claim
 * (queued, held or paid), so a cluster is seen whole even when part of it was paid in an earlier
 * run; only the queued claims in it are held.
 *
 *   1. One network: NETWORK_CLUSTER claims or more from the same network (ASN) within any hour.
 *      10 for an ordinary place; 200 on an "event" place, where a crowd shares the venue Wi-Fi.
 *   2. Burst: BURST claims or more within any 10 minutes, from anywhere. 30 for an ordinary place
 *      (more than a cafe or shop front sees honestly); no burst rule on an "event" place.
 *   3. One funding wallet, across the whole drop (its group of places): FUNDER_CLUSTER (3) or more
 *      claiming wallets whose first SOL came from the same wallet (the funder counts too if it
 *      claimed). Funders that are services (an exchange's hot wallet, a faucet: 1,000+
 *      transactions) are ignored. Most claimers hold no SOL at all, so this only sees wallets
 *      someone set up and funded by hand.
 *
 * A place's `tier` picks the thresholds: "event" gets the crowd allowance, "sleigh" (the daily
 * sleigh pot, one SOL drop paying personal sleigh drops all over the map) has no network and no
 * burst rule, since its claims come from everywhere and share the big mobile carriers; anything
 * else gets the ordinary rules. The funding-wallet rule applies to every tier.
 *
 * No phone-model rule: claims keep only the passkey id (one claim per phone per place already), no
 * model or user agent.
 */

const HOUR = 3_600;

export interface TierRules {
  /** Null: no one-network rule. */
  readonly network: number | null;
  readonly burst: number | null;
}

export const ORDINARY_RULES: TierRules = {network: 10, burst: 30};
export const EVENT_RULES: TierRules = {network: 200, burst: null};
export const SLEIGH_RULES: TierRules = {network: null, burst: null};
export const rulesFor = (tier: string): TierRules => (tier === "event" ? EVENT_RULES : tier === "sleigh" ? SLEIGH_RULES : ORDINARY_RULES);

export const NETWORK_WINDOW_SECS = HOUR;
export const BURST_WINDOW_SECS = 10 * 60;
export const FUNDER_CLUSTER = 3;
/** How far around the batch the review looks for the rest of a cluster. */
export const REVIEW_LOOKBACK_SECS = 24 * HOUR;

/** A claim the team released after an earlier hold: never held by these rules again. */
export const isReleased = (reason: string | null): boolean => reason !== null && reason.startsWith("released");

/**
 * Whether time `t` lies inside some window of length `window` holding at least `threshold` of
 * `times` (each window starting at one of them).
 */
export function inDenseWindow(times: readonly number[], t: number, window: number, threshold: number): boolean {
  const s = [...times].sort((a, b) => a - b);
  let j = 0;
  for (let i = 0; i < s.length; i++) {
    if (j < i) j = i;
    while (j + 1 < s.length && s[j + 1]! <= s[i]! + window) j++;
    if (j - i + 1 >= threshold && s[i]! <= t && t <= s[i]! + window) return true;
  }
  return false;
}

export interface ReviewInput {
  /** The queued claims this run would pay. */
  readonly candidates: readonly DueClaim[];
  /** Every live claim on the candidates' groups around the batch (candidates included). */
  readonly context: readonly ReviewClaim[];
  /** wallet -> who sent it its first SOL; absent or null: unknown or none. */
  readonly funders: ReadonlyMap<string, string | null>;
  /** Funders that are services, ignored. */
  readonly busy: ReadonlySet<string>;
}

/** Claim id -> why it is held. Candidates not in the map pass. */
export function reviewClaims(input: ReviewInput): Map<string, string> {
  const held = new Map<string, string>();
  const byPlace = new Map<string, ReviewClaim[]>();
  const byGroup = new Map<string, ReviewClaim[]>();
  for (const c of input.context) {
    (byPlace.get(c.dropId) ?? byPlace.set(c.dropId, []).get(c.dropId)!).push(c);
    (byGroup.get(c.groupId) ?? byGroup.set(c.groupId, []).get(c.groupId)!).push(c);
  }

  for (const c of input.candidates) {
    if (isReleased(c.reason)) continue;
    const place = byPlace.get(c.dropId) ?? [];
    const rules = rulesFor(c.drop.tier);

    if (rules.network !== null && c.network !== null) {
      const same = place.filter((o) => o.network === c.network).map((o) => o.createdAt);
      if (inDenseWindow(same, c.createdAt, NETWORK_WINDOW_SECS, rules.network)) {
        held.set(c.id, `review: ${rules.network}+ claims from one network (${c.network}) within an hour`);
        continue;
      }
    }

    if (rules.burst !== null && inDenseWindow(place.map((o) => o.createdAt), c.createdAt, BURST_WINDOW_SECS, rules.burst)) {
      held.set(c.id, `review: ${rules.burst}+ claims on this place within 10 minutes`);
      continue;
    }

    const funder = input.funders.get(c.wallet) ?? null;
    if (funder !== null && !input.busy.has(funder)) {
      const group = byGroup.get(c.groupId) ?? [];
      const wallets = new Set(group.filter((o) => input.funders.get(o.wallet) === funder).map((o) => o.wallet));
      if (group.some((o) => o.wallet === funder)) wallets.add(funder);
      if (wallets.size >= FUNDER_CLUSTER) {
        held.set(c.id, `review: ${wallets.size} claiming wallets funded by one wallet (${funder.slice(0, 8)}…)`);
      }
    }
  }
  return held;
}
