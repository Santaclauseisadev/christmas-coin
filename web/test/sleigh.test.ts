// @vitest-environment node
/**
 * Sleigh drops: picking a safe spot (Overpass faked), the spawn rules (holder, X, one a day,
 * reservations, the pot's cap), the walk checks, the claim against a spawn, and pots kept out of
 * every public list. The store is the memory store; signatures and checks are the real ones.
 */
import {randomBytes, randomUUID} from "node:crypto";
import {beforeEach, describe, expect, it} from "vitest";
import {issueSignIn} from "@/drops/auth";
import {submitClaim} from "@/drops/claim";
import {distanceM, type Point} from "@/drops/geo";
import type {NetworkFacts} from "@/drops/network";
import {buildQuery, candidatesIn, cellOf, clearSpotCache, countryIn, pickSpot, type OsmElement} from "@/drops/overpass";
import {relyingParty} from "@/drops/passkeys";
import {checkWalk, DEFAULT_SLEIGH_SETTINGS, sleighPrizeLamports, MAX_SPAWNS_PER_DAY, potClaimLimit, readSettings, validateSettings, WALK_TOO_FAST, WALK_UNSEEN, type SleighSettings} from "@/drops/sleigh";
import {claimSleigh, NO_SAFE_SPOT, sleighStatus, spawnSleigh, todaysPot, trackSleigh, type SleighClaimDeps, type SpawnDeps} from "@/drops/sleigh-flow";
import {parseFundRequest, potBlocksDay, rawUnits} from "@/drops/sleigh-pots";
import {MemoryDropsStore, type TrailPoint} from "@/drops/store";
import {PARIS, TestWallet, dropRow, ipFacts, readingsAt} from "./drops-helpers";

const NOW_S = 1_760_000_000;
const DAY0 = NOW_S - (NOW_S % 86_400);
const NOW_MS = NOW_S * 1000;
const DOMAIN = "drops.example.org";
const rp = relyingParty("https://drops.example.org");
const COIN = "CoinMint111111111111111111111111111111111111";
const SOL = "11111111111111111111111111111111";
/** About 500 m north of the person. */
const SPOT = {lat: PARIS.lat + 0.0045, lng: PARIS.lng};

/* --- helpers --------------------------------------------------------------------------------------- */

const offset = (p: Point, northM: number, eastM = 0): Point => ({lat: p.lat + northM / 111_320, lng: p.lng + eastM / (111_320 * Math.cos((p.lat * Math.PI) / 180))});
const square = (c: Point, halfM: number) => {
  const pts = [offset(c, halfM, -halfM), offset(c, halfM, halfM), offset(c, -halfM, halfM), offset(c, -halfM, -halfM)];
  return [...pts, pts[0]!].map((p) => ({lat: p.lat, lon: p.lng}));
};
const way = (id: number, tags: Record<string, string>, geometry: {lat: number; lon: number}[]): OsmElement => ({type: "way", id, tags, geometry});
const line = (a: Point, b: Point) => [a, b].map((p) => ({lat: p.lat, lon: p.lng}));

/** A straight walk from `from` to `to`, one reading every `stepS` seconds over `secs`. */
function walk(from: Point, to: Point, startMs: number, secs: number, stepS = 30): TrailPoint[] {
  const n = Math.floor(secs / stepS);
  return Array.from({length: n + 1}, (_, i) => ({at: startMs + i * stepS * 1000, lat: from.lat + ((to.lat - from.lat) * i) / n, lng: from.lng + ((to.lng - from.lng) * i) / n, accuracy: 8}));
}

/* --- spot picking ------------------------------------------------------------------------------------ */

describe("spot picking (Overpass)", () => {
  beforeEach(() => clearSpotCache());

  const park = way(1, {leisure: "park", name: "Good park"}, square(offset(PARIS, 500), 60));
  const tooClose = way(2, {leisure: "park"}, square(offset(PARIS, 80), 30));
  const tooFar = way(3, {leisure: "park"}, square(offset(PARIS, 1_600), 30));
  const privatePark = way(4, {leisure: "park", access: "private"}, square(offset(PARIS, 0, 600), 30));
  const byMotorway = way(5, {leisure: "park"}, square(offset(PARIS, -500), 30));
  const motorway = way(6, {highway: "motorway"}, line(offset(PARIS, -480, -400), offset(PARIS, -480, 400)));
  const inLake = way(7, {leisure: "garden"}, square(offset(PARIS, 0, -500), 20));
  const lake = way(8, {natural: "water"}, square(offset(PARIS, 0, -500), 120));
  const byRail = way(9, {place: "square"}, square(offset(PARIS, 300, 300), 15));
  const rail = way(10, {railway: "rail"}, line(offset(PARIS, 330, 0), offset(PARIS, 330, 600)));
  const military = way(11, {landuse: "military"}, square(offset(PARIS, -300, 300), 100));
  const onBase = way(12, {leisure: "park"}, square(offset(PARIS, -300, 300), 20));
  const building = way(13, {highway: "pedestrian", building: "yes"}, line(offset(PARIS, 0, 700), offset(PARIS, 0, 760)));
  const street = way(14, {highway: "pedestrian"}, line(offset(PARIS, 700, 0), offset(PARIS, 700, 60), ).concat([{lat: offset(PARIS, 700, 120).lat, lon: offset(PARIS, 700, 120).lng}]));
  const playground = way(15, {leisure: "playground"}, square(offset(PARIS, -700, 0), 15));
  const fr: OsmElement = {type: "area" as OsmElement["type"], id: 3_600_002_202, tags: {"ISO3166-1": "FR", admin_level: "2", name: "France"}};
  const all = [fr, park, tooClose, tooFar, privatePark, byMotorway, motorway, inLake, lake, byRail, rail, military, onBase, building, street, playground];

  it("keeps parks, squares, pedestrian streets and playground edges in the ring, and drops everything unsafe", () => {
    const c = candidatesIn(all, PARIS, 200, 1_000);
    expect(c.map((x) => x.osm).sort()).toEqual(["way/1", "way/14", "way/15"]);
    for (const x of c) {
      const d = distanceM(PARIS, x);
      expect(d).toBeGreaterThanOrEqual(200);
      expect(d).toBeLessThanOrEqual(1_000);
    }
    // A park's centre; a street's middle vertex; a playground's edge, not its middle.
    expect(distanceM(c.find((x) => x.osm === "way/1")!, offset(PARIS, 500))).toBeLessThan(2);
    expect(distanceM(c.find((x) => x.osm === "way/14")!, offset(PARIS, 700, 60))).toBeLessThan(2);
    expect(distanceM(c.find((x) => x.osm === "way/15")!, offset(PARIS, -700, 0))).toBeGreaterThan(10);
    expect(countryIn(all)).toBe("FR");
  });

  it("asks Overpass once per area (the answer is cached), at the configured URL, and picks at random", async () => {
    const calls: {url: string; body: string}[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({url, body: String(init.body)});
      return new Response(JSON.stringify({elements: all}), {status: 200});
    }) as unknown as typeof fetch;
    const a = await pickSpot(PARIS, {minM: 200, maxM: 1_000}, {fetch: fake, url: "https://overpass.test/api", random: () => 0});
    const b = await pickSpot(offset(PARIS, 20, 20), {minM: 200, maxM: 1_000}, {fetch: fake, url: "https://overpass.test/api", random: () => 0.99});
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://overpass.test/api");
    const q = decodeURIComponent(calls[0]!.body.replace(/^data=/, ""));
    expect(q).toContain('["leisure"="park"]');
    expect(q).toContain('"access"!~"^(private|no)$"');
    // Only the cell's centre is sent, never the person's own position.
    expect(q).not.toContain(PARIS.lat.toFixed(5));
    expect(a.ok && b.ok && a.spot.osm !== b.spot.osm).toBe(true);
    expect(a.ok && a.country).toBe("FR");
  });

  it("says so when there is no safe spot, and when Overpass is down", async () => {
    const none = (async () => new Response(JSON.stringify({elements: [privatePark, lake, inLake]}), {status: 200})) as unknown as typeof fetch;
    expect(await pickSpot(PARIS, {minM: 200, maxM: 1_000}, {fetch: none})).toEqual({ok: false, reason: "none"});
    clearSpotCache();
    const down = (async () => new Response("busy", {status: 429})) as unknown as typeof fetch;
    expect(await pickSpot(PARIS, {minM: 200, maxM: 1_000}, {fetch: down})).toEqual({ok: false, reason: "unavailable"});
  });

  it("covers every origin of a cell with one query", () => {
    const cell = cellOf(PARIS, 1_000);
    expect(distanceM(cell.center, PARIS)).toBeLessThan(800);
    expect(cell.radiusM).toBe(1_800);
    expect(buildQuery(cell.center, cell.radiusM)).toMatch(/out tags geom;/);
  });
});

/* --- the walk ---------------------------------------------------------------------------------------- */

describe("the walk checks", () => {
  const start = NOW_MS;
  const base = {origin: PARIS, spot: SPOT, startedAtMs: start, maxSpeedKmh: 15};
  const arrival = (ms: number) => readingsAt(SPOT, ms);

  it("passes a believable walk", () => {
    const trail = walk(PARIS, SPOT, start, 8 * 60);
    expect(checkWalk({...base, trail, arrival: arrival(start + 8 * 60_000 + 10_000)})).toEqual({ok: true});
  });

  it("refuses a car or bike: a stretch faster than the limit", () => {
    const trail = walk(PARIS, SPOT, start, 90, 20); // 500 m in 90 s = 20 km/h
    const v = checkWalk({...base, trail, arrival: arrival(start + 100_000)});
    expect(v).toMatchObject({ok: false, tooFast: true, message: WALK_TOO_FAST});
    expect(WALK_TOO_FAST).toBe("Sleigh drops are for walking: claims from a car or bike aren't accepted.");
  });

  it("refuses an arrival faster than the straight line allows, even with slow readings", () => {
    // Four slow readings near the start, then a jump to the spot well within the limit per stretch is impossible:
    const trail = [0, 30, 60, 90].map((s) => ({at: start + s * 1000, lat: PARIS.lat, lng: PARIS.lng, accuracy: 8}));
    expect(checkWalk({...base, trail, arrival: arrival(start + 100_000)})).toMatchObject({ok: false, tooFast: true});
  });

  it("needs at least 4 readings, starting near the origin, with no long unseen stretch", () => {
    expect(checkWalk({...base, trail: walk(PARIS, SPOT, start, 480, 240), arrival: arrival(start + 490_000)})).toMatchObject({ok: false, message: WALK_UNSEEN, tooFast: false});
    const elsewhere = walk(offset(PARIS, 0, 900), SPOT, start, 900);
    expect(checkWalk({...base, trail: elsewhere, arrival: arrival(start + 910_000)})).toMatchObject({ok: false, reason: expect.stringMatching(/starts/)});
    const gap = [...walk(PARIS, offset(PARIS, 100), start, 120), ...walk(offset(PARIS, 400), SPOT, start + 15 * 60_000, 120)];
    expect(checkWalk({...base, trail: gap, arrival: arrival(start + 18 * 60_000)})).toMatchObject({ok: false, reason: expect.stringMatching(/unseen/)});
  });
});

/* --- settings and pots ------------------------------------------------------------------------------- */

describe("settings and pot funding", () => {
  it("defaults to the owner's numbers and refuses nonsense", () => {
    expect(readSettings(null)).toEqual({enabled: false, prizeLamports: "5000000", prizeUsd: 5, minDistanceM: 200, maxDistanceM: 1_000, timeLimitMin: 30, claimRadiusM: 40, requireX: true, requireTweet: true, maxSpeedKmh: 15});
    expect(validateSettings({...DEFAULT_SLEIGH_SETTINGS, prizeLamports: "999"})).toMatchObject({ok: false});
    // Pots pay the dollar prize in SOL at the price when funded, never outside $5 to $20.
    expect(sleighPrizeLamports(5, 200)).toEqual({lamports: 25_000_000n, usd: 5});
    expect(sleighPrizeLamports(20, 125)?.lamports).toBe(160_000_000n);
    expect(sleighPrizeLamports(25, 200)).toBeNull();
    expect(sleighPrizeLamports(5, null)).toBeNull();
    // The sleigh prize is held between $5 and $20 a claim.
    expect(validateSettings({...DEFAULT_SLEIGH_SETTINGS, prizeUsd: 4.99})).toMatchObject({ok: false});
    expect(validateSettings({...DEFAULT_SLEIGH_SETTINGS, prizeUsd: 20.01})).toMatchObject({ok: false});
    expect(validateSettings({...DEFAULT_SLEIGH_SETTINGS, prizeUsd: 12.5})).toMatchObject({ok: true, value: {prizeUsd: 12.5}});
    expect(validateSettings({...DEFAULT_SLEIGH_SETTINGS, minDistanceM: 900, maxDistanceM: 950})).toMatchObject({ok: false});
    expect(readSettings("not json")).toEqual(DEFAULT_SLEIGH_SETTINGS);
  });

  it("works out the claim limit from the day's budget", () => {
    expect(potClaimLimit(500_000_000n, 5_000_000n)).toBe(100);
    expect(potClaimLimit(4_000_000n, 5_000_000n)).toBe(0);
    expect(parseFundRequest({startDate: "2026-12-20", days: 3, solPerDay: "0.5", holdMinimum: "1000"})).toEqual({ok: true, value: {startDay: "2026-12-20", days: 3, lamportsPerDay: 500_000_000n, holdMinimum: "1000"}});
    expect(parseFundRequest({startDate: "2026-02-30", days: 0, solPerDay: "x", holdMinimum: "0"})).toMatchObject({ok: false, errors: expect.arrayContaining([expect.stringMatching(/first day/)])});
    expect(rawUnits("1.5", 6)).toBe(1_500_000n);
    expect(rawUnits("1.1234567", 6)).toBeNull();
    expect(potBlocksDay(dropRow({status: "abandoned"}), NOW_S)).toBe(false);
    expect(potBlocksDay(dropRow({status: "pending", createdAt: NOW_S - 3_600}), NOW_S)).toBe(false);
    expect(potBlocksDay(dropRow({status: "active"}), NOW_S)).toBe(true);
  });
});

/* --- spawn and claim --------------------------------------------------------------------------------- */

interface World {
  store: MemoryDropsStore;
  root: Buffer;
  balances: Map<string, bigint>;
  x: {session: {id: string; token: string} | null; verified: boolean};
  network: {facts: NetworkFacts};
  spot: {result: Awaited<ReturnType<SpawnDeps["pickSpot"]>>};
  deps(nowMs?: number): SpawnDeps;
  claimDeps(nowMs: number): SleighClaimDeps;
}

async function world(over: {settings?: Partial<SleighSettings>; claimLimit?: number; pot?: boolean} = {}): Promise<World> {
  const store = new MemoryDropsStore();
  const root = randomBytes(32);
  await store.saveSleighSettings(JSON.stringify({...DEFAULT_SLEIGH_SETTINGS, enabled: true, requireTweet: false, ...over.settings}), NOW_S, "admin");
  if (over.pot !== false) {
    await store.insertDrops([
      dropRow({id: "5001", groupId: "pot-1", type: "sleigh_pot", tier: "sleigh", title: "Sleigh pot", lat: 0, lng: 0, country: "ZZ", radiusM: 40, mint: SOL, tokenProgram: SOL, amountPerClaim: "5000000", claimLimit: over.claimLimit ?? 10, opensAt: DAY0, expiresAt: DAY0 + 86_400}),
    ]);
    await store.setConditions("pot-1", {hold: {mint: COIN, minimum: "100", mode: "claim"}, xOnly: false, allowlist: false}, NOW_S);
  }
  const w: World = {
    store,
    root,
    balances: new Map(),
    x: {session: {id: "4242", token: "tok"}, verified: true},
    network: {facts: {ok: true, facts: [ipFacts()], secondOpinion: false}},
    spot: {result: {ok: true, spot: {lat: SPOT.lat, lng: SPOT.lng, kind: "park", osm: "way/1"}, country: "FR"}},
    deps: (nowMs = NOW_MS) => ({
      store,
      nowMs,
      root,
      ip: "92.184.1.2",
      xSession: w.x.session,
      network: async () => w.network.facts,
      xFacts: async (_t, id) => ({id, createdAt: w.x.verified ? NOW_S - 400 * 86_400 : NOW_S - 86_400, followers: 50}),
      walletFirstTx: async () => NOW_S - 86_400,
      holding: async (wallet) => w.balances.get(wallet) ?? 0n,
      pickSpot: async () => w.spot.result,
      newId: () => randomUUID(),
    }),
    claimDeps: (nowMs) => ({...w.deps(nowMs), domain: DOMAIN, rp}),
  };
  return w;
}

const reading = (p: Point, ms: number) => ({lat: p.lat, lng: p.lng, accuracy: 10, at: ms});

async function holder(w: World): Promise<TestWallet> {
  const t = new TestWallet();
  w.balances.set(t.address, 1_000n);
  return t;
}

/** Walks to the spot, sending a reading every 30 s; returns when it arrives (ms). */
async function walkThere(w: World, spawnId: string, wallet: string, startMs: number, secs = 8 * 60): Promise<number> {
  for (const p of walk(PARIS, SPOT, startMs + 30_000, secs - 30)) {
    const r = await trackSleigh(spawnId, wallet, {reading: p}, {store: w.store, nowMs: p.at + 1_000});
    expect(r.ok).toBe(true);
  }
  return startMs + secs * 1000 + 15_000;
}

async function claimBody(w: World, wallet: TestWallet, spawnId: string, at: number, where: Point = SPOT) {
  const {message} = await issueSignIn(w.store, {wallet: wallet.address, purpose: "claim", spawnId, domain: DOMAIN, origin: rp.origin, now: Math.floor(at / 1000)});
  return {message, signature: wallet.sign(message), readings: readingsAt(where, at)};
}

describe("asking for a sleigh drop", () => {
  it("places a personal drop in the ring for a holder with verified X, and reserves one claim of the pot", async () => {
    const w = await world();
    const me = await holder(w);
    const r = await spawnSleigh(me.address, {reading: reading(PARIS, NOW_MS - 2_000)}, w.deps());
    expect(r).toMatchObject({ok: true, value: {lat: SPOT.lat, lng: SPOT.lng, radiusM: 40, expiresAt: NOW_S + 30 * 60, status: "active"}});
    const s = [...w.store.spawns.values()][0]!;
    expect(s).toMatchObject({wallet: me.address, xAccountId: "4242", potDropId: "5001", originLat: 48.858, originLng: 2.295, country: "FR"});
    const pot = await todaysPot(w.store, NOW_S);
    expect(pot).toMatchObject({claimed: 0, reserved: 1, left: 9});
  });

  it("refuses non-holders, unverified or missing X, and a second spawn while one is out", async () => {
    const w = await world();
    const poor = new TestWallet();
    expect(await spawnSleigh(poor.address, {reading: reading(PARIS, NOW_MS)}, w.deps())).toMatchObject({ok: false, status: 403, message: expect.stringMatching(/holding/)});
    const me = await holder(w);
    w.x.verified = false;
    expect(await spawnSleigh(me.address, {reading: reading(PARIS, NOW_MS)}, w.deps())).toMatchObject({ok: false, message: expect.stringMatching(/verified X/)});
    w.x.session = null;
    expect(await spawnSleigh(me.address, {reading: reading(PARIS, NOW_MS)}, w.deps())).toMatchObject({ok: false, message: expect.stringMatching(/Verify with X/)});
    w.x = {session: {id: "4242", token: "tok"}, verified: true};
    expect(await spawnSleigh(me.address, {reading: reading(PARIS, NOW_MS)}, w.deps())).toMatchObject({ok: true});
    expect(await spawnSleigh(me.address, {reading: reading(PARIS, NOW_MS)}, w.deps())).toMatchObject({ok: false, status: 409, message: expect.stringMatching(/already have a sleigh drop/)});
    // The same X account with another wallet is one person.
    const other = await holder(w);
    expect(await spawnSleigh(other.address, {reading: reading(PARIS, NOW_MS)}, w.deps())).toMatchObject({ok: false, status: 409});
  });

  it("without the X requirement, anyone holding may ask", async () => {
    const w = await world({settings: {requireX: false}});
    w.x.session = null;
    expect(await spawnSleigh((await holder(w)).address, {reading: reading(PARIS, NOW_MS)}, w.deps())).toMatchObject({ok: true});
  });

  it("never promises more than the pot holds: active spawns count against it, expired ones free their claim", async () => {
    const w = await world({claimLimit: 2, settings: {requireX: false}});
    w.x.session = null;
    const a = await holder(w);
    const b = await holder(w);
    const c = await holder(w);
    expect(await spawnSleigh(a.address, {reading: reading(PARIS, NOW_MS)}, w.deps())).toMatchObject({ok: true});
    expect(await spawnSleigh(b.address, {reading: reading(PARIS, NOW_MS)}, w.deps())).toMatchObject({ok: true});
    expect(await spawnSleigh(c.address, {reading: reading(PARIS, NOW_MS)}, w.deps())).toMatchObject({ok: false, status: 409, message: expect.stringMatching(/taken/)});
    // Half an hour later both have melted: their claims are free again.
    const later = NOW_MS + 31 * 60_000;
    expect(await spawnSleigh(c.address, {reading: reading(PARIS, later)}, w.deps(later))).toMatchObject({ok: true});
    expect([...w.store.spawns.values()].filter((s) => s.status === "expired")).toHaveLength(2);
  });

  it(`allows ${MAX_SPAWNS_PER_DAY} tries a day, and none after today's prize`, async () => {
    const w = await world({settings: {requireX: false}});
    w.x.session = null;
    const me = await holder(w);
    let t = NOW_MS;
    for (let i = 0; i < MAX_SPAWNS_PER_DAY; i++) {
      expect(await spawnSleigh(me.address, {reading: reading(PARIS, t)}, w.deps(t))).toMatchObject({ok: true});
      t += 31 * 60_000;
    }
    expect(await spawnSleigh(me.address, {reading: reading(PARIS, t)}, w.deps(t))).toMatchObject({ok: false, status: 429});
    const done = await world({settings: {requireX: false}});
    done.x.session = null;
    const winner = await holder(done);
    await done.store.insertClaim({id: "c1", dropId: "5001", groupId: "pot-1", wallet: winner.address, xAccount: null, device: "d", status: "paid", reason: null, createdAt: NOW_S - 60, updatedAt: NOW_S, paidSig: null, network: null, coarseLat: null, coarseLng: null});
    expect(await spawnSleigh(winner.address, {reading: reading(PARIS, NOW_MS)}, done.deps())).toMatchObject({ok: false, message: expect.stringMatching(/already found today/)});
  });

  it("refuses when off, with no pot, near the pot's end, without a safe spot, or from a VPN", async () => {
    const off = await world({settings: {enabled: false}});
    expect(await spawnSleigh((await holder(off)).address, {reading: reading(PARIS, NOW_MS)}, off.deps())).toMatchObject({ok: false, message: expect.stringMatching(/paused/)});
    const none = await world({pot: false});
    expect(await spawnSleigh((await holder(none)).address, {reading: reading(PARIS, NOW_MS)}, none.deps())).toMatchObject({ok: false, message: expect.stringMatching(/no sleigh pot today/)});
    const late = await world();
    const lateMs = (DAY0 + 86_400 - 40 * 60) * 1000;
    expect(await spawnSleigh((await holder(late)).address, {reading: reading(PARIS, lateMs)}, late.deps(lateMs))).toMatchObject({ok: false, message: expect.stringMatching(/finished/)});
    const empty = await world();
    empty.spot.result = {ok: false, reason: "none"};
    expect(await spawnSleigh((await holder(empty)).address, {reading: reading(PARIS, NOW_MS)}, empty.deps())).toMatchObject({ok: false, status: 404, message: NO_SAFE_SPOT});
    expect(empty.store.spawns.size).toBe(0);
    const vpn = await world();
    vpn.network.facts = {ok: true, facts: [ipFacts({flagged: "vpn"})], secondOpinion: false};
    expect(await spawnSleigh((await holder(vpn)).address, {reading: reading(PARIS, NOW_MS)}, vpn.deps())).toMatchObject({ok: false, status: 403});
  });

  it("tells the map's button why it's grey", async () => {
    const w = await world();
    const me = await holder(w);
    const poor = new TestWallet();
    const holding = async (wallet: string) => w.balances.get(wallet) ?? 0n;
    expect(await sleighStatus(w.store, {wallet: null, sessionWallet: null, xSignedIn: true, now: NOW_S, holding})).toMatchObject({blocked: expect.stringMatching(/Connect/)});
    expect(await sleighStatus(w.store, {wallet: me.address, sessionWallet: null, xSignedIn: false, now: NOW_S, holding})).toMatchObject({blocked: "Verify your X account first."});
    expect(await sleighStatus(w.store, {wallet: poor.address, sessionWallet: null, xSignedIn: true, now: NOW_S, holding})).toMatchObject({blocked: expect.stringMatching(/holders/)});
    expect(await sleighStatus(w.store, {wallet: me.address, sessionWallet: null, xSignedIn: true, now: NOW_S, holding})).toMatchObject({blocked: null, pot: {left: 10, prizeLamports: "5000000"}});
  });
});

describe("claiming a sleigh drop", () => {
  async function spawned(w: World) {
    const me = await holder(w);
    const r = await spawnSleigh(me.address, {reading: reading(PARIS, NOW_MS - 1_000)}, w.deps());
    if (!r.ok) throw new Error(r.message);
    return {me, id: r.value.id};
  }

  it("after a real walk, queues an ordinary claim on the pot for the payout worker and marks the spawn claimed", async () => {
    const w = await world();
    const {me, id} = await spawned(w);
    const at = await walkThere(w, id, me.address, NOW_MS);
    const r = await claimSleigh(id, await claimBody(w, me, id, at), w.claimDeps(at));
    expect(r).toMatchObject({ok: true, value: {message: "On its way: about 3 minutes."}});
    const [c] = [...w.store.claims.values()];
    expect(c).toMatchObject({dropId: "5001", groupId: "pot-1", wallet: me.address, xAccount: "4242", status: "queued", coarseLat: 48.863, coarseLng: 2.295});
    expect(w.store.spawns.get(id)).toMatchObject({status: "claimed", claimId: c!.id});
    expect(await todaysPot(w.store, Math.floor(at / 1000))).toMatchObject({claimed: 1, reserved: 0, left: 9});
    // Once a day: no new spawn for this wallet today.
    expect(await spawnSleigh(me.address, {reading: reading(PARIS, at)}, w.deps(at))).toMatchObject({ok: false, status: 409});
  });

  it("with posts on X required, refuses the claim until the post has passed, then pays it", async () => {
    const w = await world({settings: {requireTweet: true}});
    const {me, id} = await spawned(w);
    const at = await walkThere(w, id, me.address, NOW_MS);
    expect(await claimSleigh(id, await claimBody(w, me, id, at), w.claimDeps(at))).toMatchObject({ok: false, status: 403, message: expect.stringMatching(/Post about the coin on X/)});
    expect(w.store.claims.size).toBe(0);
    expect(await w.store.setSpawnTweet(id, "1868000000000000001", Math.floor(at / 1000), Math.floor(at / 1000))).toBe(true);
    // The same post can't unlock a second sleigh drop.
    expect(await w.store.setSpawnTweet(id, "1868000000000000002", Math.floor(at / 1000), Math.floor(at / 1000))).toBe(false);
    const r = await claimSleigh(id, await claimBody(w, me, id, at + 1_000), w.claimDeps(at + 1_000));
    expect(r).toMatchObject({ok: true});
  });

  it("refuses outside the spawn's circle, another wallet, and a drive", async () => {
    const w = await world();
    const {me, id} = await spawned(w);
    const at = await walkThere(w, id, me.address, NOW_MS);
    expect(await claimSleigh(id, await claimBody(w, me, id, at, offset(SPOT, 150)), w.claimDeps(at))).toMatchObject({ok: false, message: expect.stringMatching(/not inside/)});
    const thief = await holder(w);
    expect(await claimSleigh(id, await claimBody(w, thief, id, at), w.claimDeps(at))).toMatchObject({ok: false, message: expect.stringMatching(/another wallet/)});

    const car = await world();
    const s = await spawned(car);
    // 500 m in 80 seconds.
    for (const p of walk(PARIS, SPOT, NOW_MS + 10_000, 80, 20)) await trackSleigh(s.id, s.me.address, {reading: p}, {store: car.store, nowMs: p.at + 500});
    const arrive = NOW_MS + 100_000;
    expect(await claimSleigh(s.id, await claimBody(car, s.me, s.id, arrive), car.claimDeps(arrive))).toMatchObject({ok: false, message: WALK_TOO_FAST});
    expect(car.store.claims.size).toBe(0);
  });

  it("refuses when the walk wasn't followed (page closed), and when the time ran out", async () => {
    const w = await world();
    const {me, id} = await spawned(w);
    const at = NOW_MS + 9 * 60_000;
    expect(await claimSleigh(id, await claimBody(w, me, id, at), w.claimDeps(at))).toMatchObject({ok: false, message: WALK_UNSEEN});
    const late = NOW_MS + 31 * 60_000;
    expect(await claimSleigh(id, await claimBody(w, me, id, late).catch(() => ({})), w.claimDeps(late))).toMatchObject({ok: false, status: 410, message: "This sleigh drop melted. Try again tomorrow."});
    expect(await trackSleigh(id, me.address, {reading: reading(PARIS, late)}, {store: w.store, nowMs: late})).toMatchObject({ok: false, status: 410});
  });

  it("checks the holder balance again at claim time", async () => {
    const w = await world();
    const {me, id} = await spawned(w);
    const at = await walkThere(w, id, me.address, NOW_MS);
    w.balances.set(me.address, 5n);
    expect(await claimSleigh(id, await claimBody(w, me, id, at), w.claimDeps(at))).toMatchObject({ok: false, status: 403, message: expect.stringMatching(/holding/)});
  });
});

/* --- pots stay out of sight -------------------------------------------------------------------------- */

describe("sleigh pots are never public drops", () => {
  it("are left out of the live list and refused by the normal claim", async () => {
    const w = await world();
    await w.store.insertDrops([dropRow({id: "7001", groupId: "g7", opensAt: NOW_S - 60, expiresAt: NOW_S + 86_400})]);
    expect((await w.store.liveDrops(NOW_S)).map((d) => d.id)).toEqual(["7001"]);
    const me = await holder(w);
    const {message} = await issueSignIn(w.store, {wallet: me.address, purpose: "claim", dropId: "5001", domain: DOMAIN, origin: rp.origin, now: NOW_S});
    const r = await submitClaim("5001", {message, signature: me.sign(message), readings: readingsAt(PARIS, NOW_MS)}, {...w.claimDeps(NOW_MS), xSession: null});
    expect(r).toMatchObject({ok: false, status: 404});
    expect(w.store.claims.size).toBe(0);
  });
});
