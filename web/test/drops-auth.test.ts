// @vitest-environment node
/** Check 2 (wallet sign-in with a single-use nonce) and the per-phone passkey, both for real. */
import {describe, expect, it} from "vitest";
import {randomBytes} from "node:crypto";
import {MANAGE_STATEMENT, claimStatement, issueSignIn, openSession, parseSignatures, sealSession, verifySignIn} from "@/drops/auth";
import {assertionOptions, registerDevice, registrationOptions, relyingParty, verifyDevice} from "@/drops/passkeys";
import {MemoryDropsStore} from "@/drops/store";
import {base58Encode} from "@/lib/base58";
import {SoftPasskey, TestWallet} from "./drops-helpers";

const NOW = 1_750_000_000;
const DOMAIN = "drops.example.org";
const ORIGIN = "https://drops.example.org";

async function signedIn(store: MemoryDropsStore, wallet: TestWallet, purpose: "claim" | "manage" = "claim", dropId = "42") {
  const {message} = await issueSignIn(store, {wallet: wallet.address, purpose, dropId, domain: DOMAIN, origin: ORIGIN, now: NOW});
  return {message, signature: wallet.sign(message)};
}

describe("wallet sign-in (check 2)", () => {
  it("accepts a fresh signature once, and records the wallet's first sight", async () => {
    const store = new MemoryDropsStore();
    const w = new TestWallet();
    const s = await signedIn(store, w);
    expect(s.message).toContain("Sign in to claim Christmas Coin drop 42.");
    const args = {...s, purpose: "claim" as const, statement: claimStatement("42"), domain: DOMAIN, now: NOW + 5};
    expect(await verifySignIn(store, args)).toEqual({ok: true, wallet: w.address});
    expect(store.wallets.get(w.address)?.firstSeenAt).toBe(NOW + 5);
    // Replaying the same signed message fails: the nonce is spent.
    expect(await verifySignIn(store, args)).toMatchObject({ok: false, reason: expect.stringMatching(/already used/)});
  });

  it("refuses someone else's wallet, another drop, another site, another purpose and expiry", async () => {
    const store = new MemoryDropsStore();
    const w = new TestWallet();
    const thief = new TestWallet();
    const base = {purpose: "claim" as const, statement: claimStatement("42"), domain: DOMAIN, now: NOW};
    const s1 = await signedIn(store, w);
    expect((await verifySignIn(store, {...base, message: s1.message, signature: thief.sign(s1.message)})).ok).toBe(false);
    expect((await verifySignIn(store, {...base, ...s1, statement: claimStatement("43")})).ok).toBe(false);
    expect((await verifySignIn(store, {...base, ...s1, domain: "evil.example"})).ok).toBe(false);
    expect((await verifySignIn(store, {...base, ...s1, purpose: "manage", statement: MANAGE_STATEMENT})).ok).toBe(false);
    expect((await verifySignIn(store, {...base, ...s1, now: NOW + 601})).ok).toBe(false);
    // None of the failures burned the nonce: the real one still works.
    expect((await verifySignIn(store, {...base, ...s1})).ok).toBe(true);
  });

  it("reads signatures as base64, base58 or hex", async () => {
    const store = new MemoryDropsStore();
    const w = new TestWallet();
    for (const enc of ["base64", "base58", "hex"] as const) {
      const {message, signature} = await signedIn(store, w);
      const raw = Buffer.from(signature, "base64");
      const sig = enc === "base64" ? signature : enc === "base58" ? base58Encode(raw) : `0x${raw.toString("hex")}`;
      expect(parseSignatures(sig).some((b) => b.equals(raw))).toBe(true);
      expect((await verifySignIn(store, {message, signature: sig, purpose: "claim", statement: claimStatement("42"), domain: DOMAIN, now: NOW})).ok).toBe(true);
    }
  });

  it("seals the creator session and refuses tampered or expired ones", () => {
    const root = randomBytes(32);
    const v = sealSession(root, {wallet: "W", exp: NOW + 10});
    expect(openSession(root, v, NOW)?.wallet).toBe("W");
    expect(openSession(root, v, NOW + 10)).toBeNull();
    expect(openSession(randomBytes(32), v, NOW)).toBeNull();
    expect(openSession(root, `${v.slice(0, -2)}AA`, NOW)).toBeNull();
  });
});

describe("passkey per phone", () => {
  const rp = relyingParty(ORIGIN);

  it("registers a phone and verifies its assertions; the device id is the credential id", async () => {
    const store = new MemoryDropsStore();
    const phone = new SoftPasskey(rp.rpID, rp.origin);
    const reg = await registrationOptions(store, rp, NOW);
    expect(await registerDevice(store, rp, phone.register(reg.challenge), NOW)).toEqual({ok: true, deviceId: phone.id});
    const opts = await assertionOptions(store, rp, phone.id, NOW);
    expect(await verifyDevice(store, rp, phone.assert(opts.challenge), NOW)).toEqual({ok: true, deviceId: phone.id});
    expect(store.devices.get(phone.id)?.counter).toBe(1);
  });

  it("refuses a reused challenge, an unknown phone, a wrong origin and a made-up challenge", async () => {
    const store = new MemoryDropsStore();
    const phone = new SoftPasskey(rp.rpID, rp.origin);
    const reg = await registrationOptions(store, rp, NOW);
    await registerDevice(store, rp, phone.register(reg.challenge), NOW);

    const opts = await assertionOptions(store, rp, null, NOW);
    const assertion = phone.assert(opts.challenge);
    expect((await verifyDevice(store, rp, assertion, NOW)).ok).toBe(true);
    expect((await verifyDevice(store, rp, phone.assert(opts.challenge), NOW)).ok).toBe(false); // spent

    const stranger = new SoftPasskey(rp.rpID, rp.origin);
    const o2 = await assertionOptions(store, rp, null, NOW);
    expect(await verifyDevice(store, rp, stranger.assert(o2.challenge), NOW)).toMatchObject({ok: false, reason: expect.stringMatching(/isn't set up/)});

    const o3 = await assertionOptions(store, rp, null, NOW);
    expect((await verifyDevice(store, rp, phone.assert(o3.challenge, {origin: "https://evil.example"}), NOW)).ok).toBe(false);
    expect((await verifyDevice(store, rp, phone.assert(Buffer.from("made-up-challenge").toString("base64url")), NOW)).ok).toBe(false);
  });

  it("refuses an expired registration challenge", async () => {
    const store = new MemoryDropsStore();
    const phone = new SoftPasskey(rp.rpID, rp.origin);
    const reg = await registrationOptions(store, rp, NOW);
    expect((await registerDevice(store, rp, phone.register(reg.challenge), NOW + 301)).ok).toBe(false);
  });
});
