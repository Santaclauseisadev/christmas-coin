/** Display helpers for the drop pages: where a drop stands, token amounts, times and distances. */
import {describe, expect, it} from "vitest";
import {CLAIM_GRACE_M, displayAmount, distanceText, dropPhase, rawFromDisplay, timeLeftText, tokenAmount} from "@/components/drops/client";
import {GPS_GRACE_M} from "@/drops/checks";

describe("drops client helpers", () => {
  const d = {status: "active" as const, opensAt: 1_000, expiresAt: 10_000, claimsLeft: 5};
  it("says where a place stands", () => {
    expect(dropPhase(d, 500)).toBe("upcoming");
    expect(dropPhase(d, 2_000)).toBe("open");
    // Claims close 5 minutes before the end.
    expect(dropPhase(d, 10_000 - 301)).toBe("open");
    expect(dropPhase(d, 10_000 - 300)).toBe("closing");
    expect(dropPhase(d, 10_000)).toBe("ended");
    expect(dropPhase({...d, claimsLeft: 0}, 2_000)).toBe("full");
    expect(dropPhase({...d, status: "paused"}, 2_000)).toBe("paused");
    expect(dropPhase({...d, status: "closed"}, 2_000)).toBe("ended");
  });
  it("formats amounts, distances and time left", () => {
    expect(tokenAmount("1500000000", 9)).toBe("1.5");
    expect(tokenAmount("123456789000000", 6)).toBe("123,456,789");
    expect(tokenAmount("1", 6)).toBe("0");
    expect(distanceText(42)).toBe("42 m");
    expect(distanceText(2_345)).toBe("2.3 km");
    expect(timeLeftText(3 * 86_400)).toBe("3 days");
    expect(timeLeftText(2 * 3_600 + 14 * 60)).toBe("2 h 14 min");
    expect(timeLeftText(0)).toBe("ended");
  });
});

describe("scaled token amounts", () => {
  it("shows what a wallet shows, and turns a typed figure back into raw units", () => {
    expect(displayAmount("1500000", {decimals: 6, uiMultiplier: 1})).toBe("1.5");
    // A tokenized stock at a 1.25 multiplier: 2 raw tokens show as 2.5.
    expect(displayAmount("2000000", {decimals: 6, uiMultiplier: 1.25})).toBe("2.5");
    expect(rawFromDisplay("2.5", {decimals: 6, uiMultiplier: 1.25})).toBe("2000000");
    expect(rawFromDisplay("1.5", {decimals: 6, uiMultiplier: 1})).toBe("1500000");
    expect(rawFromDisplay("0.0000001", {decimals: 6, uiMultiplier: 1})).toBeNull();
    expect(rawFromDisplay("abc", {decimals: 6, uiMultiplier: 1})).toBeNull();
    expect(rawFromDisplay("0", {decimals: 6, uiMultiplier: 1})).toBeNull();
  });
});

describe("claim page distance", () => {
  it("uses the server's GPS grace, so \"You're here\" means the claim's check will pass", () => {
    expect(CLAIM_GRACE_M).toBe(GPS_GRACE_M);
  });
});
