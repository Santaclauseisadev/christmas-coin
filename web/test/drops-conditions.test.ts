/** Who may claim: parsing the wizard's conditions and deciding for one wallet. */
import {describe, expect, it} from "vitest";
import {checkConditions, NO_CONDITIONS, parseConditions, publicConditions} from "@/drops/conditions";

const W = "6KgTvjCi61aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const M = "Mint1111111111111111111111111111111111111111";
const facts = {inSnapshot: null, balance: null, xVerified: false, onAllowlist: true};

describe("parseConditions", () => {
  it("absent parses as none (creation then insists on the Christmas Coin hold)", () => {
    expect(parseConditions(undefined)).toEqual({ok: true, value: NO_CONDITIONS});
  });
  it("reads hold (snapshot by default), X only and an allowlist, de-duplicated", () => {
    expect(parseConditions({hold: {mint: M, minimum: "1000"}, xOnly: true, allowlist: [W, ` ${W} `]})).toEqual({
      ok: true,
      value: {hold: {mint: M, minimum: "1000", mode: "snapshot"}, xOnly: true, allowlist: [W]},
    });
  });
  it("lists every problem", () => {
    const r = parseConditions({hold: {mint: "x", minimum: "0", mode: "later"}, allowlist: ["nope", W]});
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toHaveLength(4);
    expect(parseConditions({allowlist: []})).toMatchObject({ok: false});
  });
});

describe("checkConditions", () => {
  const hold = (mode: "claim" | "snapshot") => publicConditions({hold: {mint: M, minimum: "100", mode}, xOnly: false, allowlist: null});

  it("claim mode: the balance now must reach the minimum", () => {
    expect(checkConditions(hold("claim"), {...facts, balance: 100n}, "at least 100 XMAS")).toEqual({ok: true});
    expect(checkConditions(hold("claim"), {...facts, balance: 99n}, "at least 100 XMAS")).toMatchObject({ok: false, reason: expect.stringMatching(/holding at least 100 XMAS/)});
    expect(checkConditions(hold("claim"), facts, "x")).toMatchObject({ok: false, wait: true});
  });

  it("snapshot mode: in the snapshot, and still holding enough when claiming", () => {
    expect(checkConditions(hold("snapshot"), {...facts, inSnapshot: true, balance: 500n}, "x")).toEqual({ok: true});
    expect(checkConditions(hold("snapshot"), {...facts, inSnapshot: false, balance: 500n}, "x")).toMatchObject({ok: false});
    expect(checkConditions(hold("snapshot"), {...facts, inSnapshot: true, balance: 5n}, "x")).toMatchObject({ok: false});
    expect(checkConditions(hold("snapshot"), facts, "x")).toMatchObject({ok: false, wait: true});
  });

  it("X only and the allowlist", () => {
    const c = publicConditions({hold: null, xOnly: true, allowlist: [W]});
    expect(checkConditions(c, {...facts, xVerified: true}, "")).toEqual({ok: true});
    expect(checkConditions(c, {...facts, xVerified: false}, "")).toMatchObject({ok: false, reason: expect.stringMatching(/verified X/)});
    expect(checkConditions(c, {...facts, xVerified: true, onAllowlist: false}, "")).toMatchObject({ok: false, reason: expect.stringMatching(/team's list/)});
  });
});
