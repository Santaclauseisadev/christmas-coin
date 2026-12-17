// @vitest-environment node
/**
 * The drops store's contract, run against memory always and against a real Postgres when
 * `DROPS_TEST_DATABASE_URL` names a throwaway database (the tables are created there): drop ids
 * never reused, one claim per wallet and per phone on a drop, atomic single-use codes, nonces
 * spent once, rate-limit counts, rollback, and the 30-day privacy reduction.
 */
import {afterAll, describe, expect, it} from "vitest";
import {randomUUID} from "node:crypto";
import {Pool} from "pg";
import {MemoryDropsStore, PostgresDropsStore, type AttemptRow, type ClaimRow, type DropsStore} from "@/drops/store";
import {reduceAttemptPrivacy} from "@/drops/claim";
import {dropRow} from "./drops-helpers";

const PG_URL = process.env.DROPS_TEST_DATABASE_URL;
const NOW = 1_800_000_000;

const claim = (over: Partial<ClaimRow>): ClaimRow => ({
  id: randomUUID(),
  dropId: "1001",
  groupId: "g1",
  wallet: "W1",
  device: "D1",
  status: "queued",
  reason: null,
  createdAt: NOW,
  updatedAt: NOW,
  paidSig: null,
  network: "AS3215",
  coarseLat: 48.858,
  coarseLng: 2.295,
  ...over,
});

const attempt = (over: Partial<AttemptRow>): AttemptRow => ({
  at: NOW,
  dropId: "1001",
  ip: "92.184.1.2",
  ipHash: "h1",
  device: null,
  wallet: null,
  ok: false,
  reason: "8:outside",
  failed: true,
  gps: "[]",
  ipCountry: "FR",
  ipLat: 48.85,
  ipLng: 2.35,
  ipAsn: "AS3215",
  inside: false,
  distanceM: 420,
  claimId: null,
  ...over,
});

function contract(name: string, make: () => Promise<DropsStore>) {
  describe(name, () => {
    it("never hands out a drop id twice", async () => {
      const s = await make();
      const id = String(Math.floor(Math.random() * 1e12));
      const d = dropRow({id, pubkey: `pk${id}`, groupId: `g${id}`});
      expect(await s.dropIdTaken(id)).toBe(false);
      expect(await s.insertDrops([d])).toBe(true);
      expect(await s.dropIdTaken(id)).toBe(true);
      await s.setDropStatus(id, "abandoned", NOW);
      expect(await s.dropIdTaken(id)).toBe(true);
      expect(await s.insertDrops([dropRow({id, pubkey: `other${id}`})])).toBe(false);
      expect((await s.getDrop(id))?.status).toBe("abandoned");
    });

    it("one live claim per wallet and per phone on a drop; rejected ones don't count", async () => {
      const s = await make();
      const u = randomUUID().slice(0, 8);
      const drop = `d${u}`;
      const [Wa, Wb, Da, Db] = ["Wa", "Wb", "Da", "Db"].map((k) => `${k}-${u}`) as [string, string, string, string];
      const first = claim({dropId: drop, wallet: Wa, device: Da});
      expect(await s.insertClaim(first)).toBe(true);
      expect(await s.insertClaim(claim({dropId: drop, wallet: Wa, device: Db}))).toBe(false);
      expect(await s.insertClaim(claim({dropId: drop, wallet: Wb, device: Da}))).toBe(false);
      expect(await s.insertClaim(claim({dropId: `${drop}-2`, wallet: Wa, device: Da}))).toBe(true);
      expect(await s.liveClaimCount(drop)).toBe(1);
      expect(await s.setClaimStatus(first.id, ["held"], "queued", null, NOW)).toBe(false);
      expect(await s.setClaimStatus(first.id, ["queued"], "rejected", "test", NOW)).toBe(true);
      expect(await s.insertClaim(claim({dropId: drop, wallet: Wa, device: Da}))).toBe(true);
      const mine = await s.personClaims({wallet: Wa, device: "nope"});
      expect(mine.every((c) => c.status !== "rejected")).toBe(true);
      expect(mine.length).toBe(2);
      expect((await s.personClaims({wallet: "nobody", device: Db})).length).toBe(0);
    });

    it("spends a single-use code once, even when two claims race", async () => {
      const s = await make();
      const drop = `c${randomUUID().slice(0, 8)}`;
      await s.insertCodes(drop, ["h1", "h2"], NOW);
      expect(await s.countCodes(drop)).toBe(2);
      const r = await Promise.all([s.consumeCode(drop, "h1", "a", NOW), s.consumeCode(drop, "h1", "b", NOW)]);
      expect(r.filter(Boolean)).toHaveLength(1);
      expect(await s.codeUsed(drop, "h1")).toBe(true);
      expect(await s.codeUsed(drop, "h2")).toBe(false);
      expect(await s.codeUsed(drop, "zz")).toBeNull();
    });

    it("rolls a transaction back whole", async () => {
      const s = await make();
      const drop = `t${randomUUID().slice(0, 8)}`;
      await s.insertCodes(drop, ["h"], NOW);
      await expect(
        s.transaction([`drop:${drop}`], async (tx) => {
          expect(await tx.consumeCode(drop, "h", "x", NOW)).toBe(true);
          await tx.insertClaim(claim({dropId: drop}));
          throw new Error("refused");
        }),
      ).rejects.toThrow("refused");
      expect(await s.codeUsed(drop, "h")).toBe(false);
      expect(await s.liveClaimCount(drop)).toBe(0);
    });

    it("spends nonces once, for their purpose and subject, before expiry", async () => {
      const s = await make();
      const n = randomUUID();
      await s.issueNonce(n, "signin:claim", "W", NOW + 10);
      expect(await s.consumeNonce(n, "signin:manage", "W", NOW)).toBe(false);
      expect(await s.consumeNonce(n, "signin:claim", "V", NOW)).toBe(false);
      expect(await s.consumeNonce(n, "signin:claim", "W", NOW)).toBe(true);
      expect(await s.consumeNonce(n, "signin:claim", "W", NOW)).toBe(false);
      const old = randomUUID();
      await s.issueNonce(old, "p", "", NOW - 1);
      expect(await s.consumeNonce(old, "p", "", NOW)).toBe(false);
    });

    it("keeps a wallet's first sight and the oldest transaction found", async () => {
      const s = await make();
      const w = `w${randomUUID()}`;
      expect((await s.touchWallet(w, NOW)).firstSeenAt).toBe(NOW);
      expect((await s.touchWallet(w, NOW + 100)).firstSeenAt).toBe(NOW);
      await s.setWalletFirstTx(w, NOW - 500);
      await s.setWalletFirstTx(w, NOW - 100);
      expect((await s.touchWallet(w, NOW + 200)).firstTxAt).toBe(NOW - 500);
    });

    it("counts attempts per IP, phone or wallet within the hour, and failures apart", async () => {
      const s = await make();
      const ip = `ip${randomUUID()}`;
      await s.logAttempt(attempt({ipHash: ip, failed: true}));
      await s.logAttempt(attempt({ipHash: ip, failed: false, reason: "wait:x"}));
      await s.logAttempt(attempt({ipHash: ip, at: NOW - 4_000}));
      expect(await s.attemptCounts({ipHash: ip}, NOW - 3_600)).toEqual({total: 2, failed: 1});
      expect(await s.attemptCounts({}, NOW - 3_600)).toEqual({total: 0, failed: 0});
    });

    it("reduces attempts older than 30 days to inside/outside and a distance band", async () => {
      const s = await make();
      const ip = `r${randomUUID()}`;
      await s.logAttempt(attempt({ipHash: ip, at: NOW - 31 * 86_400, distanceM: 420}));
      await s.logAttempt(attempt({ipHash: ip, at: NOW - 5 * 86_400}));
      const n = await reduceAttemptPrivacy(s, NOW);
      expect(n).toBeGreaterThanOrEqual(1);
      expect(await s.attemptCounts({ipHash: ip}, 0)).toEqual({total: 1, failed: 1}); // the old one lost its IP hash
      if (s instanceof MemoryDropsStore) {
        const old = s.attempts.find((a) => a.at === NOW - 31 * 86_400)!;
        expect(old).toMatchObject({ip: null, ipHash: null, gps: null, ipLat: null, ipLng: null, distanceM: null, distanceBand: "100-500m", inside: false, ipCountry: "FR"});
      }
      expect(await reduceAttemptPrivacy(s, NOW)).toBe(0);
    });
  });
}

contract("memory store", async () => new MemoryDropsStore());

if (PG_URL) {
  process.env.DATABASE_URL = PG_URL;
  // One store (one small pool) for the whole run.
  const shared = new PostgresDropsStore(PG_URL);
  contract("postgres store", async () => shared);

  it("postgres: the reduction keeps a distance band", async () => {
    const s = shared;
    const pool = new Pool({connectionString: PG_URL, max: 1});
    afterAll(() => pool.end());
    const ip = `band${randomUUID()}`;
    await s.logAttempt(attempt({ipHash: ip, ipCountry: ip, at: NOW - 40 * 86_400, distanceM: 30}));
    await reduceAttemptPrivacy(s, NOW);
    const r = await pool.query("SELECT ip, ip_hash, gps, distance_m, distance_band, inside FROM drop_attempts WHERE ip_country = $1", [ip]);
    expect(r.rows[0]).toEqual({ip: null, ip_hash: null, gps: null, distance_m: null, distance_band: "25-100m", inside: false});
  });
} else {
  it.skip("postgres store (set DROPS_TEST_DATABASE_URL to a throwaway database)", () => undefined);
}
