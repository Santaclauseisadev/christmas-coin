// @vitest-environment node
/** The team dashboard's numbers, the claimers export, and the claim page's QR reading. */
import {describe, expect, it} from "vitest";
import {claimersCsv, claimsPerHour, dropStats, finishedOnChain} from "@/drops/lifecycle";
import {codeFromQr} from "@/components/drops/code-scanner";
import {dropRow} from "./drops-helpers";
import type {ClaimRow} from "@/drops/store";

const claim = (over: Partial<ClaimRow>): ClaimRow => ({
  id: "c",
  dropId: "1",
  groupId: "g",
  wallet: "W1",
  device: "d",
  status: "queued",
  reason: null,
  createdAt: 7_200,
  updatedAt: 7_200,
  paidSig: null,
  network: null,
  coarseLat: null,
  coarseLng: null,
  ...over,
});

describe("drop lifecycle", () => {
  const claims = [
    claim({id: "a", wallet: "W1", status: "paid", createdAt: 3_700}),
    claim({id: "b", wallet: "W2", status: "queued", createdAt: 3_900}),
    claim({id: "c", wallet: "W3", status: "held", createdAt: 7_300}),
    claim({id: "d", wallet: "W4", status: "rejected", createdAt: 7_400}),
  ];

  it("counts claims and unique claimers, leaving rejected claims out", () => {
    expect(dropStats(claims)).toEqual({paid: 1, queued: 1, held: 1, rejected: 1, claimers: 3, xVerified: 0});
  });

  it("buckets claims per hour", () => {
    expect(claimsPerHour(claims)).toEqual([
      {hour: 3_600, count: 2},
      {hour: 7_200, count: 1},
    ]);
  });

  it("exports claimers as CSV, oldest first, and defuses spreadsheet formulas", () => {
    const csv = claimersCsv(dropRow({id: "9"}), [...claims, claim({id: "e", wallet: "=HYPERLINK(1)", createdAt: 9_000})]);
    const lines = csv.trim().split("\n");
    expect(lines[0]).toBe("drop,wallet,x_account_id,claimed_at,status,payout_signature");
    // Each row names the place (row) its claim was made at.
    expect(lines[1]).toBe("1,W1,,1970-01-01T01:01:40.000Z,paid,");
    expect(lines).toHaveLength(5);
    expect(lines[4]).toContain(`"'=HYPERLINK(1)"`);
  });

  it("a drop can be closed once past its end or out of claims", () => {
    const d = {expiresAt: 100, claimed: 1, claimLimit: 2} as Parameters<typeof finishedOnChain>[0];
    expect(finishedOnChain(d, 99)).toBe(false);
    expect(finishedOnChain(d, 100)).toBe(true);
    expect(finishedOnChain({...d, claimed: 2}, 0)).toBe(true);
  });

  it("reads the code from a drop's QR link, and refuses another drop's", () => {
    expect(codeFromQr("https://drops.example.org/d/42#ABCDEFGHJK", "42")).toEqual({code: "ABCDEFGHJK"});
    expect(codeFromQr("https://drops.example.org/d/43#ABCDEFGHJK", "42")).toEqual({error: "That code belongs to a different drop."});
    expect(codeFromQr("ABCDEFGHJK", "42")).toEqual({code: "ABCDEFGHJK"});
    expect(codeFromQr("https://evil.example/phish", "42")).toEqual({error: "That isn't a Christmas Coin drop code."});
  });
});
