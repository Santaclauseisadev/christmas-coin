import type {Db} from "./db.js";

/**
 * The worker's view of the drops tables.
 *
 * The web app creates and owns `drops`, `drop_claims`, `drop_attempts` and `drop_push_subs` in the
 * shared Postgres. The worker touches them with a handful of plain parameterised statements; every
 * claim update is guarded by the claim's current status, so the worker can never undo a decision
 * an admin made on the site in the meantime. The tests build these tables from `schema.sql` (the
 * site's own schema), so a renamed column fails a test here.
 *
 * The worker's own bookkeeping (lock, retries, funder cache) is in `migrations/`.
 */

export type ClaimStatus = "queued" | "held" | "paid" | "rejected";

/** A queued claim due for payout, with what the worker needs of its place. */
export interface DueClaim {
  readonly id: string;
  readonly dropId: string;
  readonly groupId: string;
  readonly wallet: string;
  readonly network: string | null;
  readonly reason: string | null;
  readonly createdAt: number;
  /** The hold token amount (raw) the claim needed when made; null for older claims or no hold rule. */
  readonly holdRequired: string | null;
  readonly drop: {
    readonly pubkey: string;
    readonly mint: string;
    readonly tokenProgram: string;
    readonly tier: string;
    readonly status: string;
    readonly expiresAt: number;
  };
}

/** Any live claim (not rejected), for the review's cluster counts. */
export interface ReviewClaim {
  readonly id: string;
  readonly dropId: string;
  readonly groupId: string;
  readonly wallet: string;
  readonly network: string | null;
  readonly status: ClaimStatus;
  readonly createdAt: number;
}

/** A paid claim whose wallet asked to be pinged, with that wallet's push subscriptions. */
export interface PingDue {
  readonly claimId: string;
  readonly dropId: string;
  readonly wallet: string;
  readonly title: string;
  readonly paidSig: string | null;
}

export interface PushSub {
  readonly endpoint: string;
  readonly wallet: string;
  readonly p256dh: string;
  readonly auth: string;
}

const num = (v: unknown) => Number(v);
const str = (v: unknown) => (v === null || v === undefined ? null : String(v));

export class DropsStore {
  constructor(private readonly db: Db) {}

  async #exists(...tables: string[]): Promise<boolean> {
    const rows = await this.db.query<{t: string | null}>(`SELECT to_regclass(t)::text AS t FROM unnest($1::text[]) AS t`, [tables]);
    return rows.length === tables.length && rows.every((r) => r.t !== null);
  }

  /**
   * A creation's "hold" condition (the site's `drop_conditions`), checked just before paying; null
   * when it has none, or the site hasn't created that table yet.
   */
  async holdCondition(groupId: string): Promise<{mint: string; minimum: bigint} | null> {
    try {
      const r = (await this.db.query<{conditions: string}>(`SELECT conditions FROM drop_conditions WHERE group_id = $1`, [groupId]))[0];
      if (r === undefined) return null;
      const c = JSON.parse(r.conditions) as {hold?: {mint: string; minimum: string} | null};
      return c.hold ? {mint: c.hold.mint, minimum: BigInt(c.hold.minimum)} : null;
    } catch {
      return null;
    }
  }

  /** An NFT drop's name and metadata URI (the site's `drop_nft`), for `payout_nft`. */
  async nftOf(groupId: string): Promise<{name: string; uri: string} | null> {
    try {
      const r = (await this.db.query<{name: string; metadata_uri: string}>(`SELECT name, metadata_uri FROM drop_nft WHERE group_id = $1`, [groupId]))[0];
      return r === undefined ? null : {name: r.name, uri: r.metadata_uri};
    } catch {
      return null;
    }
  }

  /** Whether the site has created the tables the payout reads (it does on first use). */
  tablesExist(): Promise<boolean> {
    return this.#exists("drop_claims", "drops");
  }

  attemptsTableExists(): Promise<boolean> {
    return this.#exists("drop_attempts");
  }

  sleighTrailExists(): Promise<boolean> {
    return this.#exists("sleigh_trail");
  }

  /**
   * Sleigh walk readings (`at` in milliseconds) older than `beforeSecs` are deleted: a walk is only
   * needed to judge its claim.
   */
  async dropSleighTrails(beforeSecs: number): Promise<number> {
    const r = await this.db.query("DELETE FROM sleigh_trail WHERE at < $1 RETURNING 1", [beforeSecs * 1000]);
    return r.length;
  }

  pushTablesExist(): Promise<boolean> {
    return this.#exists("drop_claims", "drops", "drop_push_subs");
  }

  /**
   * Takes (or renews) the named lock until `until`, in one statement: free, expired, or already
   * ours. False when another owner holds it.
   */
  async lock(name: string, owner: string, now: number, until: number): Promise<boolean> {
    const rows = await this.db.query(
      `INSERT INTO drop_payout_lock (name, owner, until) VALUES ($1, $2, $3)
       ON CONFLICT (name) DO UPDATE SET owner = EXCLUDED.owner, until = EXCLUDED.until
         WHERE drop_payout_lock.until < $4 OR drop_payout_lock.owner = $2
       RETURNING owner`,
      [name, owner, until, now],
    );
    return rows.length === 1;
  }

  async unlock(name: string, owner: string): Promise<void> {
    await this.db.query(`DELETE FROM drop_payout_lock WHERE name = $1 AND owner = $2`, [name, owner]);
  }

  /**
   * Queued Solana claims due now, oldest first: created at or before `settledBefore`, or on a place
   * that expires at or before `rushBefore` (so its last claims are paid before it closes on chain).
   */
  async dueClaims(settledBefore: number, rushBefore: number, limit: number, skip: readonly string[]): Promise<DueClaim[]> {
    const rows = await this.db.query(
      `SELECT c.id, c.drop_id, c.group_id, c.wallet, c.network, c.reason, c.created_at,
              (to_jsonb(c) ->> 'hold_required') AS hold_required,
              d.pubkey, d.mint, d.token_program, d.tier, d.status AS drop_status, d.expires_at
         FROM drop_claims c JOIN drops d ON d.id = c.drop_id
        WHERE c.status = 'queued' AND (c.created_at <= $1 OR d.expires_at <= $2)
          AND d.chain = 'solana' AND NOT (c.id = ANY($3::text[]))
        ORDER BY c.created_at, c.id
        LIMIT $4`,
      [settledBefore, rushBefore, [...skip], limit],
    );
    return rows.map((r) => ({
      id: String(r["id"]),
      dropId: String(r["drop_id"]),
      groupId: String(r["group_id"]),
      wallet: String(r["wallet"]),
      network: str(r["network"]),
      reason: str(r["reason"]),
      createdAt: num(r["created_at"]),
      holdRequired: str(r["hold_required"]),
      drop: {
        pubkey: String(r["pubkey"]),
        mint: String(r["mint"]),
        tokenProgram: String(r["token_program"]),
        tier: String(r["tier"]),
        status: String(r["drop_status"]),
        expiresAt: num(r["expires_at"]),
      },
    }));
  }

  /** Live claims in these groups created in [from, to], for the review's counts. */
  async groupClaims(groupIds: readonly string[], from: number, to: number): Promise<ReviewClaim[]> {
    if (groupIds.length === 0) return [];
    const rows = await this.db.query(
      `SELECT id, drop_id, group_id, wallet, network, status, created_at FROM drop_claims
        WHERE group_id = ANY($1::text[]) AND status <> 'rejected' AND created_at >= $2 AND created_at <= $3
        ORDER BY created_at LIMIT 50000`,
      [[...groupIds], from, to],
    );
    return rows.map((r) => ({
      id: String(r["id"]),
      dropId: String(r["drop_id"]),
      groupId: String(r["group_id"]),
      wallet: String(r["wallet"]),
      network: str(r["network"]),
      status: String(r["status"]) as ClaimStatus,
      createdAt: num(r["created_at"]),
    }));
  }

  /** Queued to paid, with the payout's signature. False if the claim was no longer queued. */
  async markPaid(id: string, sig: string | null, reason: string | null, now: number): Promise<boolean> {
    const r = await this.db.query(`UPDATE drop_claims SET status = 'paid', paid_sig = $2, reason = $3, updated_at = $4 WHERE id = $1 AND status = 'queued' RETURNING 1`, [
      id,
      sig,
      reason,
      now,
    ]);
    await this.clearRetries(id);
    return r.length === 1;
  }

  hold(id: string, reason: string, now: number): Promise<boolean> {
    return this.#move(id, "held", reason, now);
  }

  reject(id: string, reason: string, now: number): Promise<boolean> {
    return this.#move(id, "rejected", reason, now);
  }

  async #move(id: string, to: "held" | "rejected", reason: string, now: number): Promise<boolean> {
    const r = await this.db.query(`UPDATE drop_claims SET status = $2, reason = $3, updated_at = $4 WHERE id = $1 AND status = 'queued' RETURNING 1`, [id, to, reason, now]);
    await this.clearRetries(id);
    return r.length === 1;
  }

  /** One more transient failure; returns the count so far. */
  async bumpRetries(id: string, error: string, now: number): Promise<number> {
    const r = await this.db.query<{retries: number | string}>(
      `INSERT INTO drop_payout_retries (claim_id, retries, last_error, updated_at) VALUES ($1, 1, $2, $3)
       ON CONFLICT (claim_id) DO UPDATE SET retries = drop_payout_retries.retries + 1, last_error = EXCLUDED.last_error, updated_at = EXCLUDED.updated_at
       RETURNING retries`,
      [id, error, now],
    );
    return Number(r[0]?.retries ?? 1);
  }

  async clearRetries(id: string): Promise<void> {
    await this.db.query(`DELETE FROM drop_payout_retries WHERE claim_id = $1`, [id]);
  }

  async retries(id: string): Promise<number> {
    const r = (await this.db.query<{retries: number | string}>(`SELECT retries FROM drop_payout_retries WHERE claim_id = $1`, [id]))[0];
    return r === undefined ? 0 : Number(r.retries);
  }

  /** Cached funders: wallet -> funder (null: none). Wallets not looked up yet are absent. */
  async funders(wallets: readonly string[]): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();
    if (wallets.length === 0) return out;
    const rows = await this.db.query<{wallet: string; funder: string | null}>(`SELECT wallet, funder FROM drop_wallet_funders WHERE wallet = ANY($1::text[])`, [[...wallets]]);
    for (const r of rows) out.set(r.wallet, r.funder ?? null);
    return out;
  }

  async saveFunder(wallet: string, funder: string | null, now: number): Promise<void> {
    await this.db.query(
      `INSERT INTO drop_wallet_funders (wallet, funder, looked_at) VALUES ($1, $2, $3)
       ON CONFLICT (wallet) DO UPDATE SET funder = EXCLUDED.funder, looked_at = EXCLUDED.looked_at`,
      [wallet, funder, now],
    );
  }

  /** Cached funder activity: funder -> busy. Funders not looked up yet are absent. */
  async busyFunders(funders: readonly string[]): Promise<Map<string, boolean>> {
    const out = new Map<string, boolean>();
    if (funders.length === 0) return out;
    const rows = await this.db.query<{funder: string; busy: boolean}>(`SELECT funder, busy FROM drop_funder_activity WHERE funder = ANY($1::text[])`, [[...funders]]);
    for (const r of rows) out.set(r.funder, r.busy === true);
    return out;
  }

  async saveFunderActivity(funder: string, busy: boolean, now: number): Promise<void> {
    await this.db.query(
      `INSERT INTO drop_funder_activity (funder, busy, looked_at) VALUES ($1, $2, $3)
       ON CONFLICT (funder) DO UPDATE SET busy = EXCLUDED.busy, looked_at = EXCLUDED.looked_at`,
      [funder, busy, now],
    );
  }

  /**
   * The 30-day privacy reduction: attempts older than `before` lose the IP, its hash, the raw GPS
   * and the IP location, keeping inside/outside and a distance band. The bands must match the web
   * app's own distance bands.
   */
  async reduceAttempts(before: number, now: number): Promise<number> {
    const r = await this.db.query(
      `UPDATE drop_attempts SET
         distance_band = CASE
           WHEN distance_m IS NULL THEN distance_band
           WHEN distance_m <= 25 THEN '0-25m' WHEN distance_m <= 100 THEN '25-100m' WHEN distance_m <= 500 THEN '100-500m'
           WHEN distance_m <= 5000 THEN '500m-5km' WHEN distance_m <= 50000 THEN '5-50km' WHEN distance_m <= 500000 THEN '50-500km'
           ELSE '500km+' END,
         ip = NULL, ip_hash = NULL, gps = NULL, ip_lat = NULL, ip_lng = NULL, distance_m = NULL, reduced_at = $2
       WHERE at < $1 AND reduced_at IS NULL RETURNING 1`,
      [before, now],
    );
    return r.length;
  }

  /**
   * Paid claims not pinged yet, paid since `since`, whose wallet has at least one push
   * subscription. Oldest first.
   */
  async pingsDue(since: number, limit: number): Promise<PingDue[]> {
    const rows = await this.db.query(
      `SELECT c.id, c.drop_id, c.wallet, c.paid_sig, d.title
         FROM drop_claims c JOIN drops d ON d.id = c.drop_id
        WHERE c.status = 'paid' AND c.notified_at IS NULL AND c.updated_at >= $1
          AND EXISTS (SELECT 1 FROM drop_push_subs s WHERE s.wallet = c.wallet)
        ORDER BY c.updated_at, c.id
        LIMIT $2`,
      [since, limit],
    );
    return rows.map((r) => ({claimId: String(r["id"]), dropId: String(r["drop_id"]), wallet: String(r["wallet"]), title: String(r["title"]), paidSig: str(r["paid_sig"])}));
  }

  /** Marks a claim pinged; false if it already was (so a ping is sent at most once). */
  async markNotified(claimId: string, now: number): Promise<boolean> {
    return (await this.db.query(`UPDATE drop_claims SET notified_at = $2 WHERE id = $1 AND notified_at IS NULL RETURNING 1`, [claimId, now])).length === 1;
  }

  async pushSubs(wallet: string): Promise<PushSub[]> {
    return this.db.query<PushSub>(`SELECT endpoint, wallet, p256dh, auth FROM drop_push_subs WHERE wallet = $1 ORDER BY created_at`, [wallet]);
  }

  /** Forgets a subscription the push service says is gone. */
  async dropPushSub(endpoint: string): Promise<void> {
    await this.db.query(`DELETE FROM drop_push_subs WHERE endpoint = $1`, [endpoint]);
  }
}
