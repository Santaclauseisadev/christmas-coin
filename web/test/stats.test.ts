import {describe, expect, it} from "vitest";
import {cellOf, countryName, liveStats, shortWallet, type Lookup} from "@/drops/stats";
import {MemoryDropsStore, type ClaimRow} from "@/drops/store";
import {dropRow, PARIS} from "./drops-helpers";

const NOW = 1_750_000_000;
const WALLET = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";

function claim(over: Partial<ClaimRow>): ClaimRow {
  return {id: "c1", dropId: "1001", groupId: "g1", wallet: WALLET, xAccount: "x-123", device: "phone", status: "paid", reason: null, createdAt: NOW - 100, updatedAt: NOW - 50, paidSig: "sig1", network: "AS1", coarseLat: 1, coarseLng: 2, ...over};
}

describe("live stats", () => {
  it("groups live drops by city, lists paid claims without private details, and adds up prizes", async () => {
    const store = new MemoryDropsStore();
    const LONDON = {lat: 51.5072, lng: -0.1276};
    await store.insertDrops([dropRow({id: "1001", groupId: "g1", claimLimit: 5})]);
    await store.insertDrops([dropRow({id: "1002", groupId: "g2", lat: PARIS.lat + 0.01, lng: PARIS.lng})]);
    await store.insertDrops([dropRow({id: "1003", groupId: "g3", ...LONDON, country: "GB"})]);
    await store.insertDrops([dropRow({id: "1004", groupId: "pot", type: "sleigh_pot", lat: 0, lng: 0, mint: "11111111111111111111111111111111", amountPerClaim: "5000000"})]);
    await store.insertClaim(claim({id: "c1"}));
    await store.insertClaim(claim({id: "c2", wallet: "Other1111111111111111111111111111111111111", device: "phone2", xAccount: null, updatedAt: NOW - 10}));
    await store.insertClaim(claim({id: "c3", dropId: "1004", groupId: "pot", device: "phone3", wallet: "Third111111111111111111111111111111111111111", updatedAt: NOW - 5}));
    await store.insertClaim(claim({id: "c4", status: "held", xAccount: null, device: "phone4", wallet: "Fourth11111111111111111111111111111111111111"}));

    const asked: string[] = [];
    const lookup: Lookup = async (lat, lng) => {
      asked.push(cellOf({lat, lng}));
      return lat > 50 ? {city: "London", country: "GB"} : {city: "Paris", country: "FR"};
    };
    const s = await liveStats(store, NOW, lookup);

    expect(s.cities.map((c) => [c.name, c.liveDrops])).toEqual([["Paris", 2], ["London", 1]]);
    expect(s.cities[0]!.claimsLeft).toBe(5 - 3 + 100);
    expect(s.recent.map((r) => r.id)).toEqual(["c3", "c2", "c1"]);
    expect(s.recent[0]).toMatchObject({place: "a sleigh drop", sleigh: true, dropTitle: null, amount: "5000000"});
    expect(s.recent[2]).toMatchObject({place: "Paris", wallet: "9xQe…VFin", sig: "sig1"});
    expect(JSON.stringify(s)).not.toMatch(/x-123|AS1|coarse|9xQeWvG816/);
    expect(s.totals).toMatchObject({liveDrops: 3, cities: 2, claims: 3, claimers: 3});
    expect(s.totals.prizes.find((p) => p.mint.startsWith("So1"))).toMatchObject({claims: 2, amount: "2000000"});

    // Names are cached per cell: a second call looks nothing up.
    asked.length = 0;
    await liveStats(store, NOW, lookup);
    expect(asked).toEqual([]);
  });

  it("falls back to the country when no town name is known", async () => {
    const store = new MemoryDropsStore();
    await store.insertDrops([dropRow({country: "GB"})]);
    const s = await liveStats(store, NOW, null);
    expect(s.cities[0]!.name).toBe("United Kingdom");
    expect(countryName("FR")).toBe("France");
    expect(shortWallet("abc")).toBe("abc");
  });
});

describe("demo stats", () => {
  it("only switch on outside production builds", async () => {
    const {demoStatsOn, demoStats} = await import("@/drops/demo-stats");
    expect(demoStatsOn({XMAS_DEMO_STATS: "1", NODE_ENV: "production"})).toBe(false);
    expect(demoStatsOn({NODE_ENV: "development"})).toBe(false);
    expect(demoStatsOn({XMAS_DEMO_STATS: "1", NODE_ENV: "development"})).toBe(true);
    const s = await demoStats(NOW);
    expect(s.cities[0]!.name).toBe("London");
    expect(s.recent.length).toBe(20);
  });
});
