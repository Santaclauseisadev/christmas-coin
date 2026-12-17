import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {migrate, type Db} from "../src/db.js";
import {DropsStore, type PushSub} from "../src/store.js";
import {PING_WINDOW_SECS, loadPushEnv, pingPayload, runPush, type Pusher} from "../src/push.js";
import {pgliteDb, siteSchema} from "./helpers.js";

const NOW = 1_800_000_000;
let db: Db;
let store: DropsStore;

beforeEach(async () => {
  db = await pgliteDb();
  await migrate(db);
  for (const s of siteSchema()) await db.query(s);
  store = new DropsStore(db);
  await db.query(
    `INSERT INTO drops (id, group_id, place, pubkey, creator, mint, token_program, tier, type, code_kind, title, lat, lng, radius_m, country,
                        amount_per_claim, claim_limit, opens_at, expires_at, allow_x_multi, rotating_secret, buffer_per_claim, status, created_at, updated_at)
     VALUES ('9', 'g9', 0, 'DropPk9', 'creator', 'Mint', 'TokenProg', 'team', 'location_code', 'rotating', 'Market square',
             52.5, 13.4, 100, 'DE', '1000', 200, $1, $2, false, null, '4000000', 'active', $1, $1)`,
    [NOW - 86_400, NOW + 86_400],
  );
});
afterEach(async () => {
  await db.close();
});

async function claim(id: string, wallet: string, status: string, updatedAt = NOW - 60): Promise<void> {
  await db.query(
    `INSERT INTO drop_claims (id, drop_id, group_id, wallet, device, status, created_at, updated_at, paid_sig)
     VALUES ($1, '9', 'g9', $2, $3, $4, $5, $5, $6)`,
    [id, wallet, "dev" + id, status, updatedAt, status === "paid" ? `sig-${id}` : null],
  );
}
async function sub(endpoint: string, wallet: string): Promise<void> {
  await db.query(`INSERT INTO drop_push_subs (endpoint, wallet, p256dh, auth, created_at) VALUES ($1, $2, 'p', 'a', $3)`, [endpoint, wallet, NOW]);
}

class FakePusher implements Pusher {
  sent: {endpoint: string; payload: unknown}[] = [];
  status = new Map<string, number>();
  async send(s: PushSub, payload: string) {
    const code = this.status.get(s.endpoint);
    if (code !== undefined) throw Object.assign(new Error(`push service said ${code}`), {statusCode: code});
    this.sent.push({endpoint: s.endpoint, payload: JSON.parse(payload)});
  }
}

describe("push pings", () => {
  it("pings every subscription of a paid claim's wallet once, and never again", async () => {
    await claim("c1", "Alice", "paid");
    await claim("c2", "Bob", "queued");
    await claim("c3", "Carol", "paid");
    await sub("https://push.example/a1", "Alice");
    await sub("https://push.example/a2", "Alice");
    await sub("https://push.example/b1", "Bob");
    const pusher = new FakePusher();
    expect(await runPush({store, pusher, clock: () => NOW})).toBe("pinged 1 claim(s): 2 sent, 0 subscription(s) gone, 0 failed");
    expect(pusher.sent.map((s) => s.endpoint)).toEqual(["https://push.example/a1", "https://push.example/a2"]);
    expect(pusher.sent[0]!.payload).toEqual(pingPayload({claimId: "c1", dropId: "9", title: "Market square", paidSig: "sig-c1"}));
    expect(pusher.sent[0]!.payload).toMatchObject({url: "/d/9", tag: "claim-c1"});
    expect(await runPush({store, pusher, clock: () => NOW})).toBe("nothing to ping");
    expect(pusher.sent).toHaveLength(2);
  });

  it("skips claims paid longer ago than the window, and forgets subscriptions that are gone", async () => {
    await claim("old", "Alice", "paid", NOW - PING_WINDOW_SECS - 1);
    await claim("new", "Dave", "paid");
    await sub("https://push.example/a1", "Alice");
    await sub("https://push.example/d-gone", "Dave");
    await sub("https://push.example/d-err", "Dave");
    const pusher = new FakePusher();
    pusher.status.set("https://push.example/d-gone", 410);
    pusher.status.set("https://push.example/d-err", 500);
    const logs: unknown[] = [];
    expect(await runPush({store, pusher, clock: () => NOW, log: (m, f) => logs.push({m, ...f})})).toBe("pinged 1 claim(s): 0 sent, 1 subscription(s) gone, 1 failed");
    expect((await db.query(`SELECT endpoint FROM drop_push_subs ORDER BY endpoint`)).map((r) => r["endpoint"])).toEqual(["https://push.example/a1", "https://push.example/d-err"]);
    // The endpoint is a capability URL: only its host is logged.
    expect(JSON.stringify(logs)).not.toContain("/d-err");
    expect(JSON.stringify(logs)).toContain("push.example");
  });

  it("skips while another instance pings", async () => {
    await claim("c1", "Alice", "paid");
    await sub("https://push.example/a1", "Alice");
    expect(await store.lock("drops.push", "other", NOW, NOW + 60)).toBe(true);
    expect(await runPush({store, pusher: new FakePusher(), clock: () => NOW})).toContain("another instance");
  });

  it("is a note before the web app has created its push table", async () => {
    await db.query(`DROP TABLE drop_push_subs`);
    expect(await runPush({store, pusher: new FakePusher(), clock: () => NOW})).toContain("no push subscriptions table");
  });

  it("is on only with both VAPID keys", () => {
    expect(loadPushEnv({})).toBeNull();
    expect(loadPushEnv({XMAS_VAPID_PUBLIC_KEY: "pub"})).toBeNull();
    expect(loadPushEnv({XMAS_VAPID_PUBLIC_KEY: "pub", XMAS_VAPID_PRIVATE_KEY: "priv", XMAS_VAPID_SUBJECT: "mailto:team@example.com"})).toEqual({
      publicKey: "pub",
      privateKey: "priv",
      subject: "mailto:team@example.com",
    });
  });
});
