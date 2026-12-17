// @vitest-environment node
/** Claim checks 0, 4, 5, 8, 9, 10 and 11 as pure functions, with fake clocks and GPS sets. */
import {describe, expect, it} from "vitest";
import {
  GENERIC,
  checkDropOpen,
  checkGpsInside,
  checkGpsReal,
  checkPersonLimits,
  checkRate,
  ipLimitsFor,
  checkTravel,
  checkWalletAge,
  parseReadings,
  type Check,
} from "@/drops/checks";
import type {ClaimRow} from "@/drops/store";
import {PARIS, dropRow, ipFacts, readingsAt} from "./drops-helpers";

const NOW_S = 1_750_000_000;
const NOW_MS = NOW_S * 1000;
const failed = (c: Check) => (c.ok ? null : c);

describe("check 0: the drop itself", () => {
  it("refuses paused, pending, early, ended and full drops", () => {
    expect(checkDropOpen(dropRow(), 0, NOW_S).ok).toBe(true);
    expect(failed(checkDropOpen(dropRow({status: "paused"}), 0, NOW_S))?.message).toMatch(/paused/);
    expect(failed(checkDropOpen(dropRow({status: "pending"}), 0, NOW_S))?.message).toMatch(/isn't open/);
    expect(failed(checkDropOpen(dropRow({opensAt: NOW_S + 10}), 0, NOW_S))?.message).toMatch(/hasn't opened/);
    expect(failed(checkDropOpen(dropRow({expiresAt: NOW_S}), 0, NOW_S))?.message).toMatch(/ended/);
    expect(failed(checkDropOpen(dropRow({claimLimit: 5}), 5, NOW_S))?.message).toMatch(/taken/);
  });

  it("stops taking claims 5 minutes before the end, so every approved claim can still be paid", () => {
    expect(checkDropOpen(dropRow({expiresAt: NOW_S + 6 * 60}), 0, NOW_S).ok).toBe(true);
    expect(failed(checkDropOpen(dropRow({expiresAt: NOW_S + 5 * 60}), 0, NOW_S))?.message).toMatch(/stopped taking claims/);
    expect(failed(checkDropOpen(dropRow({expiresAt: NOW_S + 60}), 0, NOW_S))?.message).toMatch(/stopped taking claims/);
  });
});

describe("check 4: wallet age", () => {
  it("needs 30 minutes from the first transaction or first sign-in, whichever is earlier", () => {
    expect(checkWalletAge(NOW_S - 30 * 60, null, NOW_S).ok).toBe(true);
    const young = failed(checkWalletAge(NOW_S - 10 * 60, null, NOW_S));
    expect(young?.check).toBe(4);
    expect(young?.message).toMatch(/try again in 20 minutes/);
    // Signed in just now, but its first transaction was a year ago.
    expect(checkWalletAge(NOW_S, NOW_S - 365 * 86_400, NOW_S).ok).toBe(true);
    // A transaction that is younger than the first sign-in does not shorten anything.
    expect(checkWalletAge(NOW_S - 40 * 60, NOW_S - 60, NOW_S).ok).toBe(true);
    expect(failed(checkWalletAge(NOW_S - 29 * 60 - 30, null, NOW_S))?.message).toMatch(/in 1 minute\b/);
  });
});

describe("check 5: per-person limits", () => {
  const W = "wallet-A";
  const D = "device-A";
  let n = 0;
  const claim = (over: Partial<ClaimRow>): ClaimRow => ({
    id: `c${n++}`,
    dropId: "other",
    groupId: "other-group",
    wallet: "someone",
    device: "some-phone",
    status: "queued",
    reason: null,
    createdAt: NOW_S - 3 * 86_400,
    updatedAt: NOW_S,
    paidSig: null,
    network: null,
    coarseLat: null,
    coarseLng: null,
    ...over,
  });
  const drop = dropRow({id: "1001", groupId: "g1"});
  const who = {wallet: W, device: D};

  it("one claim per drop, by wallet or by phone", () => {
    for (const prior of [{wallet: W}, {device: D}]) {
      const r = failed(checkPersonLimits(drop, who, [claim({dropId: "1001", groupId: "g1", ...prior})], NOW_S));
      expect(r?.message, JSON.stringify(prior)).toMatch(/already claimed this drop/);
    }
    expect(checkPersonLimits(drop, who, [claim({dropId: "1001", groupId: "g1"})], NOW_S).ok).toBe(true);
  });

  it("several places: one per person, unless a verified X account and the drop allows it", () => {
    const multi = dropRow({id: "1002", groupId: "g1", allowXMulti: true});
    const atFirst = [claim({dropId: "1001", groupId: "g1", wallet: W, device: D, xAccount: "x1"})];
    // Without X: the second place of the drop is refused, with a hint.
    expect(failed(checkPersonLimits(multi, who, atFirst, NOW_S))?.message).toMatch(/verified X account you can collect every location/);
    // With the verified X that claimed the first place: allowed.
    expect(checkPersonLimits(multi, {...who, x: "x1"}, atFirst, NOW_S).ok).toBe(true);
    // A drop that doesn't allow it: refused even with X.
    const single = dropRow({id: "1002", groupId: "g1", allowXMulti: false});
    expect(checkPersonLimits(single, {...who, x: "x1"}, atFirst, NOW_S).ok).toBe(false);
    // One X account, one wallet per drop.
    const other = {wallet: "another-wallet", device: "another-phone", x: "x1"};
    expect(failed(checkPersonLimits(multi, other, atFirst, NOW_S))?.message).toMatch(/X account has already claimed this drop with another wallet/);
  });

  it("verified X raises the daily cap to 10, counted per X account", () => {
    const day = (k: number) => Array.from({length: k}, (_, i) => claim({dropId: `d${i}`, groupId: `o${i}`, createdAt: NOW_S - 600 * (i + 1), xAccount: "x1"}));
    expect(checkPersonLimits(drop, {...who, x: "x1"}, day(9), NOW_S).ok).toBe(true);
    expect(failed(checkPersonLimits(drop, {...who, x: "x1"}, day(10), NOW_S))?.message).toMatch(/limit of 10/);
  });

  it("3 a day across all drops, per phone and per wallet", () => {
    const today = (over: Partial<ClaimRow>) => Array.from({length: 3}, (_, i) => claim({dropId: `d${i}`, groupId: `other${i}`, createdAt: NOW_S - 3_600 * (i + 1), ...over}));
    expect(failed(checkPersonLimits(drop, who, today({device: D}), NOW_S))?.message).toMatch(/limit of 3 claims/);
    expect(failed(checkPersonLimits(drop, who, today({wallet: W}), NOW_S))?.message).toMatch(/limit of 3 claims/);
    // Two today and one yesterday: fine.
    const mixed = [...today({device: D}).slice(0, 2), claim({device: D, createdAt: NOW_S - 86_400 - 1})];
    expect(checkPersonLimits(drop, who, mixed, NOW_S).ok).toBe(true);
  });
});

describe("check 8: GPS inside the radius", () => {
  const drop = {...PARIS, radiusM: 100};

  it("passes three fresh, precise readings inside", () => {
    expect(checkGpsInside(drop, readingsAt(PARIS, NOW_MS), NOW_MS).ok).toBe(true);
  });

  it("refuses one reading outside", () => {
    const r = failed(checkGpsInside(drop, readingsAt(PARIS, NOW_MS, [{}, {lat: PARIS.lat + 0.002}]), NOW_MS));
    expect(r?.check).toBe(8);
    expect(r?.message).toMatch(/not inside the drop area/);
  });

  it("allows 20 m beyond the edge for GPS drift, not more", () => {
    // 0.001035° of latitude is about 115 m; 0.00113° about 126 m.
    expect(checkGpsInside(drop, readingsAt(PARIS, NOW_MS, [{}, {lat: PARIS.lat + 0.001035}]), NOW_MS).ok).toBe(true);
    expect(failed(checkGpsInside(drop, readingsAt(PARIS, NOW_MS, [{}, {lat: PARIS.lat + 0.00113}]), NOW_MS))?.check).toBe(8);
  });

  it("needs accuracy within 50 m, or the radius if smaller", () => {
    expect(failed(checkGpsInside(drop, readingsAt(PARIS, NOW_MS, [{accuracy: 51}]), NOW_MS))?.message).toMatch(/precise/);
    const small = {...PARIS, radiusM: 25};
    expect(failed(checkGpsInside(small, readingsAt(PARIS, NOW_MS, [{accuracy: 30}]), NOW_MS))?.message).toMatch(/precise/);
    expect(checkGpsInside(small, readingsAt(PARIS, NOW_MS, [{accuracy: 25}, {accuracy: 20}, {accuracy: 10}]), NOW_MS).ok).toBe(true);
  });

  it("refuses readings over 60 s old or from the future", () => {
    expect(failed(checkGpsInside(drop, readingsAt(PARIS, NOW_MS, [{at: NOW_MS - 61_000}]), NOW_MS))?.message).toMatch(/out of date/);
    expect(failed(checkGpsInside(drop, readingsAt(PARIS, NOW_MS, [{at: NOW_MS + 31_000}]), NOW_MS))?.check).toBe(8);
  });

  it("parses only three to ten well-formed readings", () => {
    expect(parseReadings(readingsAt(PARIS, NOW_MS))).toHaveLength(3);
    expect(parseReadings(readingsAt(PARIS, NOW_MS).slice(0, 2))).toBeNull();
    expect(parseReadings([...readingsAt(PARIS, NOW_MS), {lat: "48", lng: 2, accuracy: 5, at: 1}])).toBeNull();
    expect(parseReadings("nope")).toBeNull();
  });
});

describe("check 9: GPS looks real (spoof patterns)", () => {
  const facts = [ipFacts()];
  const real = readingsAt(PARIS, NOW_MS);

  it("passes real-looking readings near the IP location", () => {
    expect(checkGpsReal(real, facts).ok).toBe(true);
  });

  it("refuses accuracy exactly 0 (a mock-location app)", () => {
    expect(failed(checkGpsReal(readingsAt(PARIS, NOW_MS, [{accuracy: 0}]), facts))?.reason).toBe("accuracy 0");
  });

  it("refuses three identical readings (a browser location override)", () => {
    const same = real.map((r) => ({...r, lat: PARIS.lat, lng: PARIS.lng}));
    const r = failed(checkGpsReal(same, facts));
    expect(r?.reason).toBe("identical readings");
    expect(r?.message).toBe(GENERIC);
  });

  it("refuses repeated timestamps and teleporting readings", () => {
    expect(failed(checkGpsReal(real.map((r) => ({...r, at: NOW_MS})), facts))?.reason).toBe("duplicate timestamps");
    const jump = readingsAt(PARIS, NOW_MS, [{}, {lat: PARIS.lat + 0.01}]); // ~1.1 km in 4 s
    expect(failed(checkGpsReal(jump, facts))?.reason).toMatch(/jump/);
  });

  it("refuses GPS far from where the network says the phone is", () => {
    const lyonIp = [ipFacts({lat: 45.76, lng: 4.84})]; // Lyon, ~390 km: still agrees
    expect(checkGpsReal(real, lyonIp).ok).toBe(true);
    const marseilleIp = [ipFacts({lat: 43.3, lng: 5.37})]; // ~660 km
    const r = failed(checkGpsReal(real, marseilleIp));
    expect(r?.check).toBe(9);
    expect(r?.message).toBe(GENERIC);
  });
});

describe("check 10: impossible travel", () => {
  const here = {...PARIS, radiusM: 100};
  const london = {lat: 51.5074, lng: -0.1278, radiusM: 100}; // ~340 km from Paris

  it("allows a plausible trip and refuses one faster than 900 km/h", () => {
    expect(checkTravel(here, [{...london, at: NOW_S - 3_600}], NOW_S).ok).toBe(true); // 340 km/h
    const r = failed(checkTravel(here, [{...london, at: NOW_S - 600}], NOW_S)); // ~2,000 km/h
    expect(r?.check).toBe(10);
    expect(r?.message).toBe(GENERIC);
  });

  it("ignores the radii: two claims inside overlapping places are never travel", () => {
    expect(checkTravel(here, [{lat: PARIS.lat + 0.001, lng: PARIS.lng, radiusM: 100, at: NOW_S}], NOW_S).ok).toBe(true);
  });

  it("checks every given last claim (the wallet's and the phone's)", () => {
    expect(checkTravel(here, [{...here, at: NOW_S - 60}, {...london, at: NOW_S - 60}], NOW_S).ok).toBe(false);
  });
});

describe("check 11: rate limits", () => {
  it("gives crowd-event drops a crowd-sized per-address limit, and keeps the strict one elsewhere", () => {
    const event = ipLimitsFor("event");
    expect(checkRate("ip", {total: 150, failed: 40}, event).ok).toBe(true);
    expect(failed(checkRate("ip", {total: 200, failed: 0}, event))?.message).toMatch(/Too many tries/);
    expect(failed(checkRate("ip", {total: 10, failed: 100}, event))?.message).toMatch(/failed tries/);
    expect(ipLimitsFor("team")).toEqual({attempts: 10, lockout: 5});
  });

  it("at most 10 attempts an hour; locked out after 5 failures", () => {
    expect(checkRate("ip", {total: 9, failed: 4}).ok).toBe(true);
    expect(failed(checkRate("ip", {total: 10, failed: 0}))?.message).toMatch(/Too many tries/);
    expect(failed(checkRate("wallet", {total: 5, failed: 5}))?.message).toMatch(/failed tries/);
  });
});
