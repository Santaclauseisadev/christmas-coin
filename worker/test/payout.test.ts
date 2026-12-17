/**
 * The payout run, the review, and the privacy job, against the web app's real tables (built from
 * `src/schema.sql`, so a column the worker reads that the site renamed fails here). The chain is a
 * fake; the last blocks check the real instructions against the IDL.
 */
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {Keypair, PublicKey, SystemProgram} from "@solana/web3.js";
import {migrate, type Db} from "../src/db.js";
import {DropsStore} from "../src/store.js";
import {PayoutAlarm, classifyPayoutError, runPayout, runPrivacy, type ChainDrop, type DropsChain} from "../src/payout.js";
import {EVENT_RULES, FUNDER_CLUSTER, ORDINARY_RULES, SLEIGH_RULES, inDenseWindow, rulesFor} from "../src/review.js";
import {funderIn, loadDropsEnv} from "../src/chain.js";
import {
  ATA_PROGRAM,
  DROPS_DISCRIMINATORS,
  ataOf,
  claimRecordAddress,
  decodeDrop,
  dropsConfigAddress,
  eventAuthorityAddress,
  payoutInstruction,
  payoutNftInstruction,
  payoutSolInstruction,
} from "../src/program.js";
import {pgliteDb, siteSchema} from "./helpers.js";

const NOW = 1_800_000_000;
const MIN = 60;

let db: Db;
let store: DropsStore;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  for (const s of siteSchema()) await db.query(s);
  store = new DropsStore(db);
});
afterEach(async () => {
  await db.close();
});

interface PlaceOpts {
  id?: string;
  group?: string;
  tier?: string;
  status?: string;
  expiresAt?: number;
}
async function place(o: PlaceOpts = {}): Promise<string> {
  const id = o.id ?? "1";
  await db.query(
    `INSERT INTO drops (id, group_id, place, pubkey, creator, mint, token_program, tier, type, code_kind, title, lat, lng, radius_m, country,
                        amount_per_claim, claim_limit, opens_at, expires_at, allow_x_multi, rotating_secret, buffer_per_claim, status, created_at, updated_at)
     VALUES ($1, $2, 0, $3, 'creator', 'Mint', 'TokenProg', $4, 'location_code', 'rotating', 'A drop',
             52.5, 13.4, 100, 'DE', '1000', 200, $5, $6, false, null, '4000000', $7, $5, $5)`,
    [id, o.group ?? "g" + id, "DropPk" + id, o.tier ?? "team", NOW - 86_400, o.expiresAt ?? NOW + 86_400, o.status ?? "active"],
  );
  return id;
}

let seq = 0;
interface ClaimOpts {
  drop?: string;
  wallet?: string;
  network?: string | null;
  age?: number;
  status?: string;
  reason?: string | null;
  holdRequired?: string;
}
async function claim(o: ClaimOpts = {}): Promise<string> {
  const id = `c${++seq}`;
  const drop = o.drop ?? "1";
  const g = (await db.query<{group_id: string}>(`SELECT group_id FROM drops WHERE id = $1`, [drop]))[0]!.group_id;
  const at = NOW - (o.age ?? 20 * MIN);
  await db.query(
    `INSERT INTO drop_claims (id, drop_id, group_id, wallet, x_account, device, status, reason, created_at, updated_at, paid_sig, network, coarse_lat, coarse_lng)
     VALUES ($1, $2, $3, $4, null, $5, $6, $7, $8, $8, null, $9, 52.5, 13.4)`,
    [id, drop, g, o.wallet ?? "W" + id, "dev" + id, o.status ?? "queued", o.reason ?? null, at, o.network === undefined ? "AS" + id : o.network],
  );
  if (o.holdRequired !== undefined) await db.query(`UPDATE drop_claims SET hold_required = $2 WHERE id = $1`, [id, o.holdRequired]);
  return id;
}

async function status(id: string): Promise<{status: string; reason: string | null; paid_sig: string | null}> {
  return (await db.query<{status: string; reason: string | null; paid_sig: string | null}>(`SELECT status, reason, paid_sig FROM drop_claims WHERE id = $1`, [id]))[0]!;
}
const count = async (where: string) => (await db.query(`SELECT 1 FROM drop_claims WHERE ${where}`)).length;

class FakeChain implements DropsChain {
  relayer = "Relayer";
  config_: {payoutAuthority: string; paused: boolean} | null = {payoutAuthority: "Relayer", paused: false};
  balance = 1_000_000_000;
  places = new Map<string, ChainDrop | null>();
  records = new Set<string>();
  funders = new Map<string, string>();
  busy = new Set<string>();
  paid: {drop: string; wallet: string; mint: string}[] = [];
  lookups = 0;
  fail: ((wallet: string) => unknown) | null = null;
  delayMs = 0;

  chainDrop(pubkey: string, d: Partial<ChainDrop> = {}) {
    this.places.set(pubkey, {claimLimit: 200, claimed: 0, opensAt: NOW - 86_400, expiresAt: NOW + 86_400, paused: false, ...d});
  }
  async now() {
    return NOW;
  }
  async config() {
    return this.config_;
  }
  async relayerBalance() {
    return this.balance;
  }
  async drops(pubkeys: readonly string[]) {
    const out = new Map<string, ChainDrop | null>();
    for (const k of pubkeys) {
      if (!this.places.has(k)) this.chainDrop(k);
      out.set(k, this.places.get(k) ?? null);
    }
    return out;
  }
  async claimRecords(pairs: readonly {drop: string; wallet: string}[]) {
    return new Set(pairs.map((p) => `${p.drop}:${p.wallet}`).filter((k) => this.records.has(k)));
  }
  async paidSignature(drop: string, wallet: string) {
    return this.records.has(`${drop}:${wallet}`) ? `sig-earlier-${wallet}` : null;
  }
  async pay(drop: {pubkey: string; mint: string}, wallet: string, _nft?: {name: string; uri: string}) {
    if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
    const k = `${drop.pubkey}:${wallet}`;
    if (this.records.has(k)) throw new Error("Simulation failed. Allocate: account Address { address: X, base: None } already in use; custom program error: 0x0");
    if (this.fail) {
      const e = this.fail(wallet);
      if (e) throw e;
    }
    this.records.add(k);
    this.paid.push({drop: drop.pubkey, wallet, mint: drop.mint});
    const d = this.places.get(drop.pubkey);
    if (d) this.places.set(drop.pubkey, {...d, claimed: d.claimed + 1});
    return `sig-${wallet}`;
  }
  async firstFunder(wallet: string) {
    this.lookups++;
    return this.funders.get(wallet) ?? null;
  }
  async isBusy(funder: string) {
    this.lookups++;
    return this.busy.has(funder);
  }
  holdings = new Map<string, bigint | null>();
  async holding(wallet: string, _mint = ""): Promise<bigint | null> {
    return this.holdings.has(wallet) ? this.holdings.get(wallet)! : 10n ** 12n;
  }
}

let chain: FakeChain;
beforeEach(() => {
  chain = new FakeChain();
  seq = 0;
});
const run = (extra: Partial<Parameters<typeof runPayout>[0]> = {}) => runPayout({store, chain, clock: () => NOW, ...extra});

describe("payout: NFT drops", () => {
  it("mints with the drop's name and metadata, and holds a claim whose metadata is missing", async () => {
    await place({id: "7", group: "gn"});
    await db.query(`UPDATE drops SET token_program = 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d', mint = 'Collection7' WHERE id = '7'`);
    await db.query(`INSERT INTO drop_nft (group_id, collection, collection_secret, name, image_uri, metadata_uri, created_at) VALUES ('gn', 'Collection7', 'sealed', 'Snow globe', 'https://i', 'https://m', $1)`, [NOW]);
    await place({id: "8", group: "gm"});
    await db.query(`UPDATE drops SET token_program = 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d' WHERE id = '8'`);
    const ok = await claim({drop: "7"});
    const orphan = await claim({drop: "8"});
    const seen: unknown[] = [];
    const pay = chain.pay.bind(chain);
    chain.pay = async (d: {pubkey: string; mint: string}, w: string, nft?: {name: string; uri: string}) => {
      seen.push(nft);
      return pay(d, w);
    };
    await run();
    expect((await status(ok)).status).toBe("paid");
    expect(seen).toEqual([{name: "Snow globe", uri: "https://m"}]);
    expect(await status(orphan)).toMatchObject({status: "held", reason: "the NFT drop's metadata was not found"});
  });

  it("passes no NFT data for token and SOL drops", async () => {
    await place();
    await claim();
    const seen: unknown[] = [];
    const pay = chain.pay.bind(chain);
    chain.pay = async (d: {pubkey: string; mint: string}, w: string, nft?: {name: string; uri: string}) => {
      seen.push(nft);
      return pay(d, w);
    };
    expect(await run()).toContain("paid 1");
    expect(seen).toEqual([undefined]);
  });
});

describe("payout: holder-only drops", () => {
  it("pays a wallet that still holds the token, holds one that sold, waits on one it can't read, and pays a released one", async () => {
    await place({id: "1", group: "gh"});
    await db.query(`INSERT INTO drop_conditions (group_id, conditions, snapshot_at, created_at) VALUES ('gh', $1, $2, $2)`, [
      JSON.stringify({hold: {mint: "HoldMint", minimum: "1000", mode: "snapshot"}, xOnly: false, allowlist: false}),
      NOW,
    ]);
    const keeps = await claim({wallet: "Keeps"});
    const sold = await claim({wallet: "Sold"});
    const unknown = await claim({wallet: "Unknown"});
    const released = await claim({wallet: "Released", reason: "released by the team"});
    chain.holdings.set("Keeps", 1000n);
    chain.holdings.set("Sold", 999n);
    chain.holdings.set("Unknown", null);
    chain.holdings.set("Released", 0n);
    const asked: [string, string][] = [];
    const holding = chain.holding.bind(chain);
    chain.holding = async (w: string, m: string) => {
      asked.push([w, m]);
      return holding(w, m);
    };
    await run();
    expect((await status(keeps)).status).toBe("paid");
    expect(await status(sold)).toMatchObject({status: "held", reason: "review: the wallet no longer holds the token this drop is for"});
    expect((await status(unknown)).status).toBe("queued");
    expect((await status(released)).status).toBe("paid");
    expect(asked.every(([, m]) => m === "HoldMint")).toBe(true);
    expect(asked.map(([w]) => w)).not.toContain("Released");
  });

  it("re-checks the amount the claim needed when made ($20 worth then), not the drop's stored minimum", async () => {
    await place({id: "1", group: "gu"});
    await db.query(`INSERT INTO drop_conditions (group_id, conditions, snapshot_at, created_at) VALUES ('gu', $1, null, $2)`, [
      JSON.stringify({hold: {mint: "HoldMint", minimum: "1", mode: "claim"}, xOnly: false, allowlist: false}),
      NOW,
    ]);
    const enough = await claim({wallet: "Enough", holdRequired: "5000"});
    const short = await claim({wallet: "Short", holdRequired: "5000"});
    chain.holdings.set("Enough", 5000n);
    chain.holdings.set("Short", 4999n);
    await run();
    expect((await status(enough)).status).toBe("paid");
    expect((await status(short)).status).toBe("held");
  });

  it("asks for no balance on a drop without a hold condition", async () => {
    await place({id: "1", group: "gx"});
    await db.query(`INSERT INTO drop_conditions (group_id, conditions, snapshot_at, created_at) VALUES ('gx', $1, null, $2)`, [JSON.stringify({hold: null, xOnly: true, allowlist: false}), NOW]);
    await claim();
    const holding = vi.spyOn(chain, "holding");
    expect(await run()).toContain("paid 1");
    expect(holding).not.toHaveBeenCalled();
  });
});

describe("payout: the queue", () => {
  it("pays only claims older than the settlement delay (2 minutes by default), in batches", async () => {
    await place();
    const due = [await claim({age: 40 * MIN}), await claim({age: 30 * MIN}), await claim({age: 20 * MIN}), await claim({age: 3 * MIN}), await claim({age: 2 * MIN})];
    const fresh = await claim({age: MIN});
    const out = await run({batchSize: 2});
    expect(out).toContain("paid 5");
    for (const id of due) expect(await status(id)).toMatchObject({status: "paid", paid_sig: expect.stringMatching(/^sig-/)});
    expect((await status(fresh)).status).toBe("queued");
    expect(chain.paid).toHaveLength(5);
  });

  it("pays SOL drops and token drops alike, passing the drop's mint", async () => {
    await place({id: "1"});
    await place({id: "2"});
    await db.query(`UPDATE drops SET mint = $1 WHERE id = '2'`, [SystemProgram.programId.toBase58()]);
    await claim({drop: "1", wallet: "TokenFan"});
    await claim({drop: "2", wallet: "SolFan"});
    expect(await run()).toContain("paid 2");
    expect(chain.paid.map((p) => [p.wallet, p.mint]).sort()).toEqual([
      ["SolFan", SystemProgram.programId.toBase58()],
      ["TokenFan", "Mint"],
    ]);
  });

  it("only pays Solana drops", async () => {
    await place({id: "1"});
    await place({id: "2"});
    await db.query(`UPDATE drops SET chain = 'other' WHERE id = '2'`);
    const sol = await claim({drop: "1"});
    const other = await claim({drop: "2"});
    await run();
    expect((await status(sol)).status).toBe("paid");
    expect((await status(other)).status).toBe("queued");
  });

  it("with nothing due, asks Solana nothing", async () => {
    await place();
    await claim({age: MIN});
    const config = vi.spyOn(chain, "config");
    expect(await run()).toBe("nothing due");
    expect(config).not.toHaveBeenCalled();
  });

  it("honours a tuned settlement delay", async () => {
    await place();
    const c = await claim({age: 6 * MIN});
    const young = await claim({age: 4 * MIN});
    await run({settleSecs: 5 * MIN});
    expect((await status(c)).status).toBe("paid");
    expect((await status(young)).status).toBe("queued");
  });

  it("pays a place's fresh claims early when it expires within half an hour", async () => {
    await place({expiresAt: NOW + 10 * MIN});
    chain.chainDrop("DropPk1", {expiresAt: NOW + 10 * MIN});
    const c = await claim({age: 10});
    await run();
    expect((await status(c)).status).toBe("paid");
  });

  it("two concurrent runs pay each claim once", async () => {
    await place();
    const ids = await Promise.all(Array.from({length: 6}, () => claim()));
    chain.delayMs = 5;
    const outs = await Promise.all([run(), run()]);
    expect(chain.paid).toHaveLength(6);
    expect(new Set(chain.paid.map((p) => p.wallet)).size).toBe(6);
    expect(outs.some((o) => o.includes("another instance"))).toBe(true);
    for (const id of ids) expect((await status(id)).status).toBe("paid");
  });

  it("waits while another instance holds the lock, and takes it over once it lapses", async () => {
    await place();
    const c = await claim();
    expect(await store.lock("drops.payout", "other", NOW, NOW + 60)).toBe(true);
    expect(await run()).toContain("another instance");
    expect((await status(c)).status).toBe("queued");
    expect(await run({clock: () => NOW + 61})).toContain("paid 1");
  });

  it("stops starting payouts once asked to stop (shutdown)", async () => {
    await place();
    const a = await claim();
    const b = await claim();
    let n = 0;
    const out = await run({shouldStop: () => n++ > 1});
    expect(out).toMatch(/paid [01]/);
    const left = [(await status(a)).status, (await status(b)).status].filter((s) => s === "queued");
    expect(left.length).toBeGreaterThan(0);
  });

  it("is a note, not a failure, before the site has created its tables", async () => {
    const bare = await pgliteDb();
    await migrate(bare);
    expect(await runPayout({store: new DropsStore(bare), chain})).toContain("no drops tables");
    expect(await runPrivacy(new DropsStore(bare))).toContain("no drops tables");
    await bare.close();
  });
});

describe("payout: the place's state", () => {
  it("leaves claims queued on a place paused in the database or on chain", async () => {
    await place({id: "1", status: "paused"});
    await place({id: "2"});
    chain.chainDrop("DropPk2", {paused: true});
    const a = await claim({drop: "1"});
    const b = await claim({drop: "2"});
    const out = await run();
    expect((await status(a)).status).toBe("queued");
    expect((await status(b)).status).toBe("queued");
    expect(out).toContain("waiting 2");
    expect(chain.paid).toHaveLength(0);
  });

  it("rejects claims on a place expired on chain or full; holds those whose account is gone", async () => {
    await place({id: "1"});
    await place({id: "2"});
    await place({id: "3"});
    chain.chainDrop("DropPk1", {expiresAt: NOW - 1});
    chain.chainDrop("DropPk2", {claimLimit: 1, claimed: 0});
    chain.places.set("DropPk3", null);
    const expired = await claim({drop: "1"});
    const first = await claim({drop: "2", age: 30 * MIN});
    const over = await claim({drop: "2", age: 20 * MIN});
    const gone = await claim({drop: "3"});
    await run();
    expect(await status(expired)).toMatchObject({status: "rejected", reason: "the drop expired before payout"});
    expect((await status(first)).status).toBe("paid");
    expect(await status(over)).toMatchObject({status: "rejected", reason: "the drop has paid its last claim"});
    expect((await status(gone)).status).toBe("held");
    expect(chain.paid).toHaveLength(1);
  });

  it("raises an alarm when the relayer is not the payout authority or is out of SOL; pays nothing while paused", async () => {
    await place();
    const c = await claim();
    chain.config_ = {payoutAuthority: "Relayer", paused: true};
    expect(await run()).toContain("paused");
    chain.config_ = {payoutAuthority: "SomeoneElse", paused: false};
    await expect(run()).rejects.toThrow(PayoutAlarm);
    await expect(run()).rejects.toThrow(/payout authority/);
    chain.config_ = null;
    await expect(run()).rejects.toThrow(/config account was not found/);
    chain.config_ = {payoutAuthority: "Relayer", paused: false};
    chain.balance = 1_000;
    await expect(run()).rejects.toThrow(/top it up/);
    expect((await status(c)).status).toBe("queued");
    // The lock is released after a failed run.
    chain.balance = 1e9;
    expect(await run()).toContain("paid 1");
  });
});

describe("payout: paying", () => {
  it("rejects a definitive on-chain refusal with the program's error", async () => {
    await place();
    const c = await claim();
    chain.fail = () => new Error("Simulation failed. Error processing Instruction 0: custom program error: 0x1773");
    await run();
    expect(await status(c)).toMatchObject({status: "rejected", reason: "chain: Expired"});
  });

  it("retries a transient failure on the next run, and holds the claim after five", async () => {
    await place();
    const c = await claim();
    chain.fail = () => new Error("fetch failed: ECONNRESET");
    for (let i = 1; i <= 4; i++) {
      expect(await run()).toContain("retry later 1");
      expect((await status(c)).status).toBe("queued");
      expect(await store.retries(c)).toBe(i);
    }
    await run();
    const s = await status(c);
    expect(s.status).toBe("held");
    expect(s.reason).toMatch(/payout failed 5 times: fetch failed/);
    // Released by the team, it starts afresh and is paid once the RPC is back.
    await db.query(`UPDATE drop_claims SET status = 'queued', reason = 'released by admin' WHERE id = $1`, [c]);
    expect(await store.retries(c)).toBe(0);
    chain.fail = null;
    await run();
    expect((await status(c)).status).toBe("paid");
  });

  it("waits, uncounted, when the program reports the drop paused mid-run", async () => {
    await place();
    const c = await claim();
    chain.fail = () => new Error("custom program error: 0x1771");
    await run();
    expect((await status(c)).status).toBe("queued");
    expect(await store.retries(c)).toBe(0);
  });

  it("raises an alarm when the program says the relayer is not the payout authority", async () => {
    await place();
    const c = await claim();
    chain.fail = () => new Error("custom program error: 0x1778");
    await expect(run()).rejects.toThrow(PayoutAlarm);
    expect((await status(c)).status).toBe("queued");
  });

  it("never pays a wallet twice: an existing ClaimRecord is recorded as paid with its signature", async () => {
    await place();
    const before = await claim({wallet: "Alice"});
    chain.records.add("DropPk1:Alice");
    await run();
    expect(await status(before)).toMatchObject({status: "paid", paid_sig: "sig-earlier-Alice", reason: "already paid on chain"});
    expect(chain.paid).toHaveLength(0);
  });

  it("treats 'already in use' at send time as already paid", async () => {
    await place();
    const c = await claim({wallet: "Bob"});
    // The record lands between the pre-check and the send (another instance, or a slow RPC).
    const real = chain.claimRecords.bind(chain);
    chain.claimRecords = async (pairs) => {
      const out = await real(pairs);
      chain.records.add("DropPk1:Bob");
      return out;
    };
    await run();
    expect(await status(c)).toMatchObject({status: "paid", paid_sig: "sig-earlier-Bob"});
    expect(chain.paid).toHaveLength(0);
  });

  it("never moves a claim an admin decided on in the meantime", async () => {
    await place();
    const c = await claim();
    const real = chain.claimRecords.bind(chain);
    chain.claimRecords = async (pairs) => {
      await db.query(`UPDATE drop_claims SET status = 'rejected', reason = 'rejected by admin' WHERE id = $1`, [c]);
      return real(pairs);
    };
    await run();
    expect(await status(c)).toMatchObject({status: "rejected", reason: "rejected by admin"});
  });
});

describe("the payout review holds, never rejects", () => {
  it("holds an ordinary place's claims when 10 come from one network within an hour", async () => {
    await place();
    const ids: string[] = [];
    for (let i = 0; i < ORDINARY_RULES.network!; i++) ids.push(await claim({network: "AS3320", age: 20 * MIN + i * 3 * MIN}));
    const other = await claim({network: "AS6805"});
    await run();
    for (const id of ids) expect(await status(id)).toMatchObject({status: "held", reason: expect.stringContaining("one network")});
    expect((await status(other)).status).toBe("paid");
    expect(await count(`status = 'rejected'`)).toBe(0);
  });

  it("does not hold 9 from one network, nor the same claims spread over more than an hour", async () => {
    await place({id: "1"});
    await place({id: "2"});
    for (let i = 0; i < 9; i++) await claim({drop: "1", network: "AS1"});
    for (let i = 0; i < 10; i++) await claim({drop: "2", network: "AS1", age: 20 * MIN + i * 7 * MIN});
    await run();
    expect(await count(`status <> 'paid'`)).toBe(0);
  });

  it("lets an event crowd share one venue network", async () => {
    await place({tier: "event"});
    for (let i = 0; i < 40; i++) await claim({network: "AS-venue"});
    await run({batchSize: 100});
    expect(chain.paid).toHaveLength(40);
  });

  it("uses the ordinary rules for any tier but event", () => {
    expect(rulesFor("team")).toBe(ORDINARY_RULES);
    expect(rulesFor("seed")).toBe(ORDINARY_RULES);
    expect(rulesFor("event")).toBe(EVENT_RULES);
    expect(EVENT_RULES.burst).toBeNull();
  });

  it("holds a burst of 30 claims within 10 minutes on an ordinary place", async () => {
    await place();
    const ids: string[] = [];
    for (let i = 0; i < ORDINARY_RULES.burst!; i++) ids.push(await claim({age: 20 * MIN + i * 10}));
    await run({batchSize: 100});
    for (const id of ids) expect(await status(id)).toMatchObject({status: "held", reason: expect.stringContaining("10 minutes")});
  });

  it("holds wallets funded by one wallet, across a drop's places, unless the funder is a service", async () => {
    await place({id: "1", group: "G"});
    await place({id: "2", group: "G"});
    await place({id: "3", group: "H"});
    const farm = [await claim({drop: "1", wallet: "F1"}), await claim({drop: "2", wallet: "F2"}), await claim({drop: "1", wallet: "F3"})];
    for (const w of ["F1", "F2", "F3"]) chain.funders.set(w, "Farmer");
    const two = [await claim({drop: "3", wallet: "P1"}), await claim({drop: "3", wallet: "P2"})];
    for (const w of ["P1", "P2"]) chain.funders.set(w, "Parent");
    const exchange = [await claim({drop: "3", wallet: "E1"}), await claim({drop: "3", wallet: "E2"}), await claim({drop: "3", wallet: "E3"})];
    for (const w of ["E1", "E2", "E3"]) chain.funders.set(w, "Exchange");
    chain.busy.add("Exchange");
    await run();
    expect(FUNDER_CLUSTER).toBe(3);
    for (const id of farm) expect(await status(id)).toMatchObject({status: "held", reason: expect.stringContaining("funded by one wallet")});
    for (const id of [...two, ...exchange]) expect((await status(id)).status).toBe("paid");
  });

  it("counts claims already paid toward a cluster, and caches each wallet's funder", async () => {
    await place();
    await claim({wallet: "A", status: "paid"});
    await claim({wallet: "B", status: "paid"});
    const c = await claim({wallet: "C"});
    for (const w of ["A", "B", "C"]) chain.funders.set(w, "Farmer");
    await run();
    expect((await status(c)).status).toBe("held");
    const lookups = chain.lookups;
    await claim({wallet: "D"});
    await run();
    // Only D (and nothing already cached) was looked up.
    expect(chain.lookups).toBe(lookups + 1);
  });

  it("makes a claim wait while its funder is unknown, and counts a failed lookup as a retry", async () => {
    await place();
    const waits = await claim({wallet: "Later"});
    expect(await run({lookupsPerRun: 0})).toContain("waiting 1");
    expect((await status(waits)).status).toBe("queued");
    chain.firstFunder = async () => {
      throw new Error("rpc down");
    };
    expect(await run()).toContain("retry later 1");
    expect(await store.retries(waits)).toBe(1);
  });

  it("pays a claim the team released, even though its cluster is still there", async () => {
    await place();
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) ids.push(await claim({network: "AS1"}));
    await run();
    await db.query(`UPDATE drop_claims SET status = 'queued', reason = 'released by admin' WHERE id = $1`, [ids[0]!]);
    await run();
    expect((await status(ids[0]!)).status).toBe("paid");
    expect((await status(ids[1]!)).status).toBe("held");
  });

  it("finds dense windows", () => {
    expect(inDenseWindow([0, 10, 20], 10, 20, 3)).toBe(true);
    expect(inDenseWindow([0, 10, 21], 10, 20, 3)).toBe(false);
    expect(inDenseWindow([0, 10, 20, 500], 500, 20, 3)).toBe(false);
  });
});

describe("the sleigh tier (daily sleigh pots)", () => {
  async function pot(expiresAt = NOW + 86_400): Promise<string> {
    await place({id: "9", group: "pot", tier: "sleigh", expiresAt});
    await db.query(`UPDATE drops SET type = 'sleigh_pot', mint = $1, lat = 0, lng = 0 WHERE id = '9'`, [SystemProgram.programId.toBase58()]);
    chain.chainDrop("DropPk9", {expiresAt});
    return "9";
  }

  it("has no one-network rule and no burst rule", async () => {
    expect(rulesFor("sleigh")).toBe(SLEIGH_RULES);
    expect(SLEIGH_RULES).toEqual({network: null, burst: null});
    await pot();
    // 40 claims within a few minutes, all on one mobile carrier: an ordinary place would hold them.
    for (let i = 0; i < 40; i++) await claim({drop: "9", network: "AS-carrier", age: 20 * MIN + i * 5});
    await run({batchSize: 100});
    expect(chain.paid).toHaveLength(40);
    expect(chain.paid.every((p) => p.mint === SystemProgram.programId.toBase58())).toBe(true);
    expect(await count(`status = 'held'`)).toBe(0);
  });

  it("keeps the shared-funder rule", async () => {
    await pot();
    const farm = [await claim({drop: "9", wallet: "S1"}), await claim({drop: "9", wallet: "S2"}), await claim({drop: "9", wallet: "S3"})];
    for (const w of ["S1", "S2", "S3"]) chain.funders.set(w, "Farmer");
    const honest = await claim({drop: "9", wallet: "S4"});
    await run();
    for (const id of farm) expect(await status(id)).toMatchObject({status: "held", reason: expect.stringContaining("funded by one wallet")});
    expect((await status(honest)).status).toBe("paid");
  });

  it("pays a claim queued in the pot's last minutes at once (the rush rule)", async () => {
    await pot(NOW + 12 * MIN);
    const late = await claim({drop: "9", age: 5});
    await run();
    expect((await status(late)).status).toBe("paid");
  });
});

describe("privacy", () => {
  it("deletes sleigh walk readings older than 30 days", async () => {
    const old = (NOW - 31 * 86_400) * 1000;
    const fresh = (NOW - 86_400) * 1000;
    await db.query(`INSERT INTO sleigh_trail (spawn_id, at, lat, lng, accuracy) VALUES ('s1', $1, 48.85, 2.29, 8), ('s1', $2, 48.86, 2.29, 8)`, [old, fresh]);
    expect(await runPrivacy(store, NOW)).toContain("deleted 1 sleigh walk reading(s)");
    expect((await db.query(`SELECT at FROM sleigh_trail`)).length).toBe(1);
  });

  it("reduces attempts older than 30 days to inside/outside and a distance band", async () => {
    const day = 86_400;
    const ins = (at: number, d: number) =>
      db.query(
        `INSERT INTO drop_attempts (at, drop_id, ip, ip_hash, device, wallet, ok, reason, failed, gps, ip_country, ip_lat, ip_lng, ip_asn, inside, distance_m, claim_id)
         VALUES ($1, '1', '1.2.3.4', 'h', 'dev', 'W', true, 'ok', false, '[52.5,13.4]', 'DE', 52.5, 13.4, 'AS1', true, $2, null)`,
        [at, d],
      );
    await ins(NOW - 31 * day, 40);
    await ins(NOW - 29 * day, 40);
    expect(await runPrivacy(store, NOW)).toBe("reduced 1 attempt(s) older than 30 days");
    const rows = await db.query<Record<string, unknown>>(`SELECT ip, ip_hash, gps, ip_lat, distance_m, distance_band, inside, ip_country FROM drop_attempts ORDER BY at`);
    expect(rows[0]).toMatchObject({ip: null, ip_hash: null, gps: null, ip_lat: null, distance_m: null, distance_band: "25-100m", inside: true, ip_country: "DE"});
    expect(rows[1]).toMatchObject({ip: "1.2.3.4", distance_band: null});
    expect(await runPrivacy(store, NOW)).toContain("no attempts");
  });
});

describe("errors and environment", () => {
  it("classifies payout failures", () => {
    expect(classifyPayoutError(new Error("custom program error: 0x1774")).kind).toBe("refused");
    expect(classifyPayoutError({message: "x", logs: ["Program log: AnchorError ... Error Number: 6003. Error Message: This drop has expired."]})).toMatchObject({kind: "refused", reason: "chain: Expired"});
    expect(classifyPayoutError(new Error('{"InstructionError":[0,{"Custom":6000}]}')).kind).toBe("paused");
    expect(classifyPayoutError(new Error("custom program error: 0x1778")).kind).toBe("fatal");
    expect(classifyPayoutError(new Error("custom program error: 0x1772")).kind).toBe("transient");
    expect(classifyPayoutError(new Error("block height exceeded")).kind).toBe("transient");
    const inUse = Object.assign(new Error("Simulation failed"), {logs: ["Allocate: account Address { address: Q, base: None } already in use"]});
    expect(classifyPayoutError(inUse).kind).toBe("claimed");
  });

  it("reads the env, and never echoes a bad key", () => {
    expect(loadDropsEnv({})).toEqual({ok: false, missing: ["SOLANA_RPC_URL", "XMAS_DROPS_PROGRAM_ID", "XMAS_DROPS_RELAYER_KEY"]});
    const bad = "not-a-key-0OIl";
    expect(() => loadDropsEnv({SOLANA_RPC_URL: "http://127.0.0.1:8899", XMAS_DROPS_PROGRAM_ID: PROGRAM.toBase58(), XMAS_DROPS_RELAYER_KEY: bad})).toThrow(
      expect.objectContaining({message: expect.not.stringContaining(bad)}),
    );
    const kp = Keypair.generate();
    const base = {SOLANA_RPC_URL: "http://127.0.0.1:8899", XMAS_DROPS_PROGRAM_ID: PROGRAM.toBase58(), XMAS_DROPS_RELAYER_KEY: JSON.stringify([...kp.secretKey])};
    const ok = loadDropsEnv({...base, XMAS_DROPS_SETTLE_MINUTES: "5"});
    expect(ok.ok && ok.drops.chain.relayer).toBe(kp.publicKey.toBase58());
    expect(ok.ok && ok.drops.settleSecs).toBe(300);
    const dflt = loadDropsEnv(base);
    expect(dflt.ok && dflt.drops.settleSecs).toBe(120);
    expect(() => loadDropsEnv({...base, XMAS_DROPS_PROGRAM_ID: "nope"})).toThrow(/XMAS_DROPS_PROGRAM_ID/);
  });

  it("finds a wallet's first funder in a parsed transaction", () => {
    const sys = (type: string, info: Record<string, unknown>) => ({program: "system", programId: SystemProgram.programId, parsed: {type, info}});
    expect(funderIn([sys("transfer", {source: "Funder", destination: "W", lamports: 1})], [], "W")).toBe("Funder");
    expect(funderIn([], [{instructions: [sys("createAccount", {source: "Payer", newAccount: "W"})]}], "W")).toBe("Payer");
    expect(funderIn([sys("transfer", {source: "W", destination: "X"})], [], "W")).toBe(null);
  });
});

// ------------------------------------------------------------------------------------------------
// The real instructions, against the IDL
// ------------------------------------------------------------------------------------------------

interface IdlIx {
  name: string;
  discriminator: number[];
  accounts: {name: string; writable?: boolean; signer?: boolean; address?: string}[];
  args: unknown[];
}
const idl = JSON.parse(readFileSync(fileURLToPath(new URL("../src/idl/xmas_drops.json", import.meta.url)), "utf8")) as {
  address: string;
  metadata: {name: string};
  instructions: IdlIx[];
  accounts: {name: string; discriminator: number[]}[];
  errors: {code: number; name: string}[];
  types: {name: string; type: {fields: {name: string; type: string}[]}}[];
};
/** Any valid key: the program id is read from the environment at runtime, never from the IDL. */
const PROGRAM = Keypair.generate().publicKey;

describe("the IDL", () => {
  it("is xmas_drops, with the NFT instructions, and the error codes the worker relies on", () => {
    expect(idl.metadata.name).toBe("xmas_drops");
    expect(idl.instructions.map((i) => i.name)).toContain("payout_nft");
    expect(idl.instructions.map((i) => i.name)).toContain("create_nft_drop");
    const code = (name: string) => idl.errors.find((e) => e.name === name)?.code;
    expect([code("Paused"), code("DropPaused"), code("NotOpen"), code("Expired"), code("LimitReached"), code("NotPayoutAuthority")]).toEqual([6000, 6001, 6002, 6003, 6004, 6008]);
  });
});

describe("payout_nft instruction against the IDL", () => {
  it("has the IDL's discriminator, accounts, flags, and the name and uri as borsh strings", () => {
    const spec = idl.instructions.find((i) => i.name === "payout_nft")!;
    const [relayer, wallet, drop, collection, asset] = Array.from({length: 5}, () => Keypair.generate().publicKey);
    const ix = payoutNftInstruction({program: PROGRAM, payoutAuthority: relayer!, drop: drop!, collection: collection!, asset: asset!, wallet: wallet!, name: "Snow globe", uri: "https://x/y"});
    expect([...ix.data.subarray(0, 8)]).toEqual(spec.discriminator);
    expect(ix.data.subarray(8).toString("hex")).toBe(Buffer.concat([Buffer.from([10, 0, 0, 0]), Buffer.from("Snow globe"), Buffer.from([11, 0, 0, 0]), Buffer.from("https://x/y")]).toString("hex"));
    expect(ix.keys).toHaveLength(spec.accounts.length);
    spec.accounts.forEach((a, i) => {
      expect(ix.keys[i]!.isWritable, a.name).toBe(a.writable === true);
      expect(ix.keys[i]!.isSigner, a.name).toBe(a.signer === true);
      if (a.address) expect(ix.keys[i]!.pubkey.toBase58(), a.name).toBe(a.address);
    });
    const at = (name: string) => ix.keys[spec.accounts.findIndex((a) => a.name === name)]!.pubkey.toBase58();
    expect(at("collection")).toBe(collection!.toBase58());
    expect(at("asset")).toBe(asset!.toBase58());
    expect(at("claim_record")).toBe(claimRecordAddress(PROGRAM, drop!, wallet!).toBase58());
    expect(at("event_authority")).toBe(eventAuthorityAddress(PROGRAM).toBase58());
  });
});

describe("payout_sol instruction against the IDL", () => {
  it("has the IDL's discriminator, accounts, order and flags", () => {
    const spec = idl.instructions.find((i) => i.name === "payout_sol")!;
    const relayer = Keypair.generate().publicKey;
    const wallet = Keypair.generate().publicKey;
    const drop = Keypair.generate().publicKey;
    const ix = payoutSolInstruction({program: PROGRAM, payoutAuthority: relayer, drop, wallet});
    expect([...ix.data]).toEqual(spec.discriminator);
    expect(ix.keys).toHaveLength(spec.accounts.length);
    spec.accounts.forEach((a, i) => {
      expect(ix.keys[i]!.isWritable, a.name).toBe(a.writable === true);
      expect(ix.keys[i]!.isSigner, a.name).toBe(a.signer === true);
      if (a.address) expect(ix.keys[i]!.pubkey.toBase58(), a.name).toBe(a.address);
    });
    const at = (name: string) => ix.keys[spec.accounts.findIndex((a) => a.name === name)]!.pubkey.toBase58();
    expect(at("wallet")).toBe(wallet.toBase58());
    expect(at("claim_record")).toBe(claimRecordAddress(PROGRAM, drop, wallet).toBase58());
    expect(at("event_authority")).toBe(eventAuthorityAddress(PROGRAM).toBase58());
  });
});

describe("payout instruction against the IDL", () => {
  it("has the IDL's discriminator, accounts, order, flags and PDAs", () => {
    const spec = idl.instructions.find((i) => i.name === "payout")!;
    const relayer = Keypair.generate().publicKey;
    const creator = Keypair.generate().publicKey;
    const wallet = Keypair.generate().publicKey;
    const mint = Keypair.generate().publicKey;
    const tokenProgram = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
    const id = Buffer.alloc(8);
    id.writeBigUInt64LE(42n);
    const drop = PublicKey.findProgramAddressSync([Buffer.from("drop"), creator.toBuffer(), id], PROGRAM)[0];
    const ix = payoutInstruction({program: PROGRAM, payoutAuthority: relayer, drop, mint, tokenProgram, wallet});

    expect([...ix.data]).toEqual(spec.discriminator);
    expect(spec.args).toEqual([]);
    expect(ix.keys).toHaveLength(spec.accounts.length);
    spec.accounts.forEach((a, i) => {
      expect(ix.keys[i]!.isWritable, a.name).toBe(a.writable === true);
      expect(ix.keys[i]!.isSigner, a.name).toBe(a.signer === true);
      if (a.address) expect(ix.keys[i]!.pubkey.toBase58(), a.name).toBe(a.address);
    });
    const at = (name: string) => ix.keys[spec.accounts.findIndex((a) => a.name === name)]!.pubkey.toBase58();
    expect(at("payout_authority")).toBe(relayer.toBase58());
    expect(at("config")).toBe(dropsConfigAddress(PROGRAM).toBase58());
    expect(at("config")).toBe(PublicKey.findProgramAddressSync([Buffer.from("drops_config")], PROGRAM)[0].toBase58());
    expect(at("drop")).toBe(drop.toBase58());
    expect(at("vault")).toBe(ataOf(drop, mint, tokenProgram).toBase58());
    expect(at("wallet_token")).toBe(PublicKey.findProgramAddressSync([wallet.toBuffer(), tokenProgram.toBuffer(), mint.toBuffer()], ATA_PROGRAM)[0].toBase58());
    expect(at("claim_record")).toBe(PublicKey.findProgramAddressSync([Buffer.from("claim"), drop.toBuffer(), wallet.toBuffer()], PROGRAM)[0].toBase58());
    expect(at("claim_record")).toBe(claimRecordAddress(PROGRAM, drop, wallet).toBase58());
    expect(at("token_program")).toBe(tokenProgram.toBase58());
    expect(at("event_authority")).toBe(eventAuthorityAddress(PROGRAM).toBase58());
    expect(at("program")).toBe(PROGRAM.toBase58());
  });

  it("decodes Drop by the IDL's field layout, and knows its account discriminators", () => {
    for (const [name, key] of [["Drop", "dropAccount"], ["DropsConfig", "configAccount"], ["ClaimRecord", "claimRecordAccount"]] as const) {
      expect([...DROPS_DISCRIMINATORS[key]], name).toEqual(idl.accounts.find((a) => a.name === name)!.discriminator);
    }
    const fields = idl.types.find((t) => t.name === "Drop")!.type.fields;
    const creator = Keypair.generate().publicKey;
    const u64 = (n: bigint) => {
      const b = Buffer.alloc(8);
      b.writeBigUInt64LE(n);
      return b;
    };
    const i64 = (n: bigint) => {
      const b = Buffer.alloc(8);
      b.writeBigInt64LE(n);
      return b;
    };
    const u32 = (n: number) => {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(n);
      return b;
    };
    const vals: Record<string, Buffer> = {
      creator: creator.toBuffer(),
      drop_id: u64(7n),
      mint: creator.toBuffer(),
      token_program: creator.toBuffer(),
      amount_per_claim: u64(1000n),
      claim_limit: u32(200),
      claimed: u32(5),
      opens_at: i64(100n),
      expires_at: i64(200n),
      buffer_per_claim: u64(4_000_000n),
      paused: Buffer.from([1]),
      bump: Buffer.from([254]),
    };
    const data = Buffer.concat([DROPS_DISCRIMINATORS.dropAccount, ...fields.map((f) => vals[f.name]!)]);
    expect(decodeDrop(data)).toMatchObject({dropId: 7n, claimLimit: 200, claimed: 5, opensAt: 100, expiresAt: 200, bufferPerClaim: 4_000_000n, paused: true});
  });
});
