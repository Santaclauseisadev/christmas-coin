// @vitest-environment node
/** Check 1's codes: the rotating 30-second window and single-use codes stored as hashes. */
import {describe, expect, it} from "vitest";
import {randomBytes} from "node:crypto";
import {checkRotatingCode, currentRotatingCode, hashCode, isSingleUseShape, newSingleUseCode, normaliseCode, qrPayload, rotatingCodeFor, windowOf} from "@/drops/codes";
import {MemoryDropsStore} from "@/drops/store";
import {openCodeSecret, sealCodeSecret} from "@/drops/crypto";

const secret = Buffer.alloc(32, 7);

describe("rotating code", () => {
  const T = 1_800_000_010; // 10 s into a window

  it("is 10 characters, stable within a window, and different in the next", () => {
    const a = currentRotatingCode(secret, T);
    expect(a.code).toMatch(/^[0-9A-Z]{10}$/);
    expect(currentRotatingCode(secret, T + 5).code).toBe(a.code);
    expect(currentRotatingCode(secret, T + 30).code).not.toBe(a.code);
    expect(a.secondsLeft).toBe(30 - (T % 30));
  });

  it("is accepted in its own window and the next one, never after", () => {
    const code = rotatingCodeFor(secret, windowOf(T));
    expect(checkRotatingCode(secret, code, T)).toBe(true);
    expect(checkRotatingCode(secret, code, T + 30)).toBe(true); // the previous window
    expect(checkRotatingCode(secret, code, T + 60)).toBe(false); // a minute-old screenshot
    expect(checkRotatingCode(secret, code, T - 30)).toBe(false); // not valid before it exists
  });

  it("depends on the drop's secret", () => {
    const code = rotatingCodeFor(secret, windowOf(T));
    expect(checkRotatingCode(Buffer.alloc(32, 8), code, T)).toBe(false);
  });

  it("forgives case, dashes and Crockford look-alikes", () => {
    const code = rotatingCodeFor(secret, windowOf(T));
    const messy = code.toLowerCase().replace(/0/g, "o").replace(/1/g, "l").replace(/(.{5})/, "$1-");
    expect(checkRotatingCode(secret, messy, T)).toBe(true);
    expect(normaliseCode("o-i l")).toBe("011");
    expect(checkRotatingCode(secret, "short", T)).toBe(false);
  });

  it("keeps the secret sealed per drop", () => {
    const root = randomBytes(32);
    const boxed = sealCodeSecret(root, "42", secret);
    expect(boxed).not.toContain(secret.toString("base64url"));
    expect(openCodeSecret(root, "42", boxed)?.equals(secret)).toBe(true);
    expect(openCodeSecret(root, "43", boxed)).toBeNull(); // bound to its drop
    expect(openCodeSecret(randomBytes(32), "42", boxed)).toBeNull();
  });
});

describe("single-use codes", () => {
  it("are 128 random bits and stored only as hashes", () => {
    const codes = new Set(Array.from({length: 200}, () => newSingleUseCode()));
    expect(codes.size).toBe(200);
    for (const c of codes) expect(isSingleUseShape(c)).toBe(true);
    const c = [...codes][0]!;
    expect(hashCode(c)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashCode(c.toLowerCase())).toBe(hashCode(c));
    expect(hashCode(c)).not.toContain(c);
  });

  it("work once: the second use of a code is refused, even when racing", async () => {
    const store = new MemoryDropsStore();
    const code = newSingleUseCode();
    await store.insertCodes("7", [hashCode(code)], 1);
    expect(await store.codeUsed("7", hashCode(code))).toBe(false);
    const [a, b] = await Promise.all([store.consumeCode("7", hashCode(code), "c1", 2), store.consumeCode("7", hashCode(code), "c2", 2)]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect(await store.codeUsed("7", hashCode(code))).toBe(true);
    expect(await store.consumeCode("7", hashCode(code), "c3", 3)).toBe(false);
    // Another place's code never matches here.
    expect(await store.codeUsed("8", hashCode(code))).toBeNull();
  });
});

it("a QR code is a link with the code after the #", () => {
  expect(qrPayload("https://drops.example.org/", "123", "ABC")).toBe("https://drops.example.org/d/123#ABC");
});
