// @vitest-environment node
/**
 * The claim pipeline (checks 0-11) end to end with a real wallet signature and a real passkey, and
 * fake IP services, chain and clock. Each test changes one thing from a claim that passes.
 */
import {describe, expect, it} from "vitest";
import {randomBytes} from "node:crypto";
import {issueSignIn} from "@/drops/auth";
import {GENERIC} from "@/drops/checks";
import {submitClaim, type ClaimDeps} from "@/drops/claim";
import {hashCode, newSingleUseCode, rotatingCodeFor, windowOf} from "@/drops/codes";
import {sealCodeSecret} from "@/drops/crypto";
import type {NetworkFacts} from "@/drops/network";
import {assertionOptions, registerDevice, registrationOptions, relyingParty} from "@/drops/passkeys";
import {MemoryDropsStore, type DropRow} from "@/drops/store";
import {PARIS, SoftPasskey, TestWallet, dropRow, ipFacts, readingsAt} from "./drops-helpers";

const NOW_S = 1_760_000_000;
const NOW_MS = NOW_S * 1000;
const DOMAIN = "drops.example.org";
const rp = relyingParty("https://drops.example.org");
const IP = "92.184.1.2";
const OLD_WALLET = NOW_S - 86_400;

interface Person {
  wallet: TestWallet;
  phone: SoftPasskey;
}

async function setup(drop: Partial<DropRow> = {}, extra: DropRow[] = []) {
  const store = new MemoryDropsStore();
  const root = randomBytes(32);
  // Crowd-event tier by default: these tests send many claims from one IP address.
  const d = dropRow({tier: "event", opensAt: NOW_S - 3_600, expiresAt: NOW_S + 86_400, ...drop});
  for (const row of [d, ...extra]) await store.insertDrops([row]);
  const network: {facts: NetworkFacts} = {facts: {ok: true, facts: [ipFacts()], secondOpinion: false}};
  const chain = {firstTx: OLD_WALLET as number | null | "error"};
  const calls = {network: 0};

  async function person(): Promise<Person> {
    const p = {wallet: new TestWallet(), phone: new SoftPasskey(rp.rpID, rp.origin)};
    const reg = await registrationOptions(store, rp, NOW_S);
    await registerDevice(store, rp, p.phone.register(reg.challenge), NOW_S);
    return p;
  }

  async function body(p: Person, dropId = d.id, over: Record<string, unknown> = {}) {
    const {message} = await issueSignIn(store, {wallet: p.wallet.address, purpose: "claim", dropId, domain: DOMAIN, origin: rp.origin, now: NOW_S});
    const opts = await assertionOptions(store, rp, p.phone.id, NOW_S);
    const target = (await store.getDrop(dropId))!;
    return {message, signature: p.wallet.sign(message), passkey: p.phone.assert(opts.challenge), readings: readingsAt(target, NOW_MS), ...over};
  }

  function deps(over: Partial<ClaimDeps> = {}): ClaimDeps {
    return {
      store,
      nowMs: NOW_MS,
      root,
      domain: DOMAIN,
      rp,
      ip: IP,
      network: async () => {
        calls.network++;
        return network.facts;
      },
      walletFirstTx: async () => chain.firstTx,
      newId: () => `claim-${Math.random().toString(36).slice(2)}`,
      xSession: null,
      xFacts: async () => ({error: "no X in these tests"}),
      ...over,
    };
  }

  const claim = (p: Person, over: Record<string, unknown> = {}, dropId = d.id, depOver: Partial<ClaimDeps> = {}) =>
    body(p, dropId, over).then((b) => submitClaim(dropId, b, deps(depOver)));

  return {store, root, drop: d, network, chain, calls, person, body, deps, claim};
}

describe("a claim that passes every check", () => {
  it("is queued for payout and logged; the phone decided nothing", async () => {
    const t = await setup();
    const p = await t.person();
    const r = await t.claim(p);
    expect(r).toMatchObject({ok: true, claimStatus: "queued", message: "On its way: about 3 minutes."});
    const [c] = [...t.store.claims.values()];
    expect(c).toMatchObject({dropId: t.drop.id, wallet: p.wallet.address, device: p.phone.id, status: "queued", network: "AS3215", coarseLat: 48.858, coarseLng: 2.295});
    const a = t.store.attempts.at(-1)!;
    expect(a).toMatchObject({ok: true, reason: "queued", wallet: p.wallet.address, device: p.phone.id, inside: true, ip: IP, ipCountry: "FR"});
    expect(a.ipHash).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("check 0 and 1: the drop and its code", () => {
  it("refuses a missing, paused, ended or full drop", async () => {
    const t = await setup();
    const p = await t.person();
    expect(await submitClaim("999", {}, t.deps())).toMatchObject({ok: false, status: 404});
    await t.store.setDropStatus(t.drop.id, "paused", NOW_S);
    expect(await t.claim(p)).toMatchObject({ok: false, message: expect.stringMatching(/paused/)});
    const ended = await setup({expiresAt: NOW_S});
    expect(await ended.claim(await ended.person())).toMatchObject({ok: false, status: 410});
  });

  it("rotating code: the current or previous 30 s window only", async () => {
    const secret = randomBytes(32);
    const t = await setup({type: "location_code", codeKind: "rotating"});
    t.store.drops.set(t.drop.id, {...t.drop, type: "location_code", codeKind: "rotating", rotatingSecret: sealCodeSecret(t.root, t.drop.id, secret)});
    const w = windowOf(NOW_S);
    expect(await t.claim(await t.person(), {})).toMatchObject({ok: false, message: expect.stringMatching(/needs the code/)});
    expect(await t.claim(await t.person(), {code: rotatingCodeFor(secret, w - 2)})).toMatchObject({ok: false, message: expect.stringMatching(/isn't valid any more/)});
    expect(await t.claim(await t.person(), {code: rotatingCodeFor(secret, w - 1)})).toMatchObject({ok: true});
    expect(await t.claim(await t.person(), {code: rotatingCodeFor(secret, w)})).toMatchObject({ok: true});
  });

  it("single-use code: unknown and reused codes are refused; a code is spent only by a successful claim", async () => {
    const t = await setup({type: "location_code", codeKind: "single_use"});
    const code = newSingleUseCode();
    await t.store.insertCodes(t.drop.id, [hashCode(code)], NOW_S);
    expect(await t.claim(await t.person(), {code: newSingleUseCode()})).toMatchObject({ok: false, message: "That code isn't valid for this drop."});
    // A claim that fails later (outside the area) leaves the code unspent.
    const far = readingsAt({lat: PARIS.lat + 0.01, lng: PARIS.lng}, NOW_MS);
    expect(await t.claim(await t.person(), {code, readings: far})).toMatchObject({ok: false, message: expect.stringMatching(/not inside/)});
    expect(await t.store.codeUsed(t.drop.id, hashCode(code))).toBe(false);
    expect(await t.claim(await t.person(), {code})).toMatchObject({ok: true});
    expect(await t.claim(await t.person(), {code})).toMatchObject({ok: false, status: 409, message: "That code has already been used."});
  });
});

describe("checks 2-4: wallet and phone", () => {
  it("2: refuses a signature by another wallet and a replayed sign-in", async () => {
    const t = await setup();
    const p = await t.person();
    const b = await t.body(p);
    const thief = new TestWallet();
    expect(await submitClaim(t.drop.id, {...b, signature: thief.sign(b.message)}, t.deps())).toMatchObject({ok: false, status: 401});
    expect(await submitClaim(t.drop.id, b, t.deps())).toMatchObject({ok: true});
    const again = await t.body(p);
    expect(await submitClaim(t.drop.id, {...again, message: b.message, signature: b.signature}, t.deps())).toMatchObject({ok: false, status: 401});
  });

  it("2b: refuses a claim without this phone's passkey", async () => {
    const t = await setup();
    const p = await t.person();
    const stranger = new SoftPasskey(rp.rpID, rp.origin);
    const opts = await assertionOptions(t.store, rp, null, NOW_S);
    expect(await t.claim(p, {passkey: stranger.assert(opts.challenge)})).toMatchObject({ok: false, status: 401, message: expect.stringMatching(/passkey/)});
  });

  it("3: one claim per wallet per drop", async () => {
    const t = await setup();
    const p = await t.person();
    expect((await t.claim(p)).ok).toBe(true);
    const otherPhone = {wallet: p.wallet, phone: (await t.person()).phone};
    expect(await t.claim(otherPhone)).toMatchObject({ok: false, message: "This wallet has already claimed this drop."});
  });

  it("4: a wallet first seen now waits 30 minutes unless its first transaction is older", async () => {
    const t = await setup();
    t.chain.firstTx = null; // no transactions at all
    expect(await t.claim(await t.person())).toMatchObject({ok: false, message: expect.stringMatching(/30 minutes after their first use/)});
    t.chain.firstTx = NOW_S - 60; // a transaction a minute ago: still new
    expect(await t.claim(await t.person())).toMatchObject({ok: false});
    t.chain.firstTx = "error"; // the RPC is down: first sight alone decides
    expect(await t.claim(await t.person())).toMatchObject({ok: false});
    t.chain.firstTx = NOW_S - 31 * 60;
    expect(await t.claim(await t.person())).toMatchObject({ok: true});
  });

  it("4: a wallet that signed in 30 minutes ago may claim with no transactions", async () => {
    const t = await setup();
    t.chain.firstTx = null;
    const p = await t.person();
    await t.store.touchWallet(p.wallet.address, NOW_S - 30 * 60);
    expect(await t.claim(p)).toMatchObject({ok: true});
  });
});

describe("check 5: per-person limits", () => {
  it("one phone, many wallets: the second wallet is refused at the same drop", async () => {
    const t = await setup();
    const p = await t.person();
    expect((await t.claim(p)).ok).toBe(true);
    expect(await t.claim({wallet: new TestWallet(), phone: p.phone})).toMatchObject({ok: false, message: "You've already claimed this drop."});
  });

  it("without a passkey the wallet stands in for the phone", async () => {
    const t = await setup();
    const p = await t.person();
    expect(await t.claim(p, {passkey: undefined})).toMatchObject({ok: true});
    expect([...t.store.claims.values()][0]!.device).toBe(`wallet:${p.wallet.address}`);
  });
});

describe("checks 6-10: never say which signal tripped", () => {
  it("6: a VPN is refused with the generic message, the real reason logged", async () => {
    const t = await setup();
    t.network.facts = {ok: true, facts: [ipFacts({flagged: "proxycheck: vpn"})], secondOpinion: false};
    const r = await t.claim(await t.person());
    expect(r).toMatchObject({ok: false, message: GENERIC});
    expect(t.store.attempts.at(-1)!.reason).toBe("6:proxycheck: vpn");
  });

  it("6: an iCloud Private Relay exit in the drop's country is let through, even in another city", async () => {
    const t = await setup();
    // Flagged as anonymous and placed in Marseille, 660 km from the Paris drop: Apple's list says it is a relay exit in FR.
    t.network.facts = {ok: true, facts: [ipFacts({flagged: "proxycheck: vpn, anonymous", lat: 43.3, lng: 5.37})], secondOpinion: false, relay: "FR"};
    expect(await t.claim(await t.person())).toMatchObject({ok: true});
    t.network.facts = {ok: true, facts: [ipFacts({flagged: "proxycheck: vpn, anonymous"})], secondOpinion: false, relay: "BE"};
    expect(await t.claim(await t.person())).toMatchObject({ok: false, message: GENERIC});
    expect(t.store.attempts.at(-1)!.reason).toMatch(/^7:iCloud Private Relay exit in BE/);
  });

  it("6: a service that is down makes the claim wait, and nothing is used up", async () => {
    const t = await setup({type: "location_code", codeKind: "single_use"});
    const code = newSingleUseCode();
    await t.store.insertCodes(t.drop.id, [hashCode(code)], NOW_S);
    t.network.facts = {ok: false, wait: true, reason: "proxycheck unreachable"};
    const p = await t.person();
    expect(await t.claim(p, {code})).toMatchObject({ok: false, status: 503, retry: true});
    expect(await t.store.codeUsed(t.drop.id, hashCode(code))).toBe(false);
    expect(t.store.attempts.at(-1)).toMatchObject({failed: false, reason: "wait:proxycheck unreachable"});
    t.network.facts = {ok: true, facts: [ipFacts()], secondOpinion: false};
    expect(await t.claim(p, {code})).toMatchObject({ok: true});
  });

  it("7: wrong country or too far is refused generically", async () => {
    const t = await setup();
    t.network.facts = {ok: true, facts: [ipFacts({country: "US", lat: 40.7, lng: -74})], secondOpinion: false};
    expect(await t.claim(await t.person())).toMatchObject({ok: false, message: GENERIC});
    t.network.facts = {ok: true, facts: [ipFacts({lat: 43.7, lng: 7.27})], secondOpinion: false}; // Nice
    expect(await t.claim(await t.person())).toMatchObject({ok: false, message: GENERIC});
  });

  it("8: outside the radius is refused plainly", async () => {
    const t = await setup();
    const far = readingsAt({lat: PARIS.lat + 0.002, lng: PARIS.lng}, NOW_MS);
    expect(await t.claim(await t.person(), {readings: far})).toMatchObject({ok: false, message: expect.stringMatching(/not inside the drop area/)});
    expect(t.store.attempts.at(-1)).toMatchObject({inside: false});
  });

  it("9: a spoofed fix (identical readings) is refused generically", async () => {
    const t = await setup();
    const spoof = readingsAt(PARIS, NOW_MS).map((r) => ({...r, lat: PARIS.lat, lng: PARIS.lng, accuracy: 5}));
    expect(await t.claim(await t.person(), {readings: spoof})).toMatchObject({ok: false, message: GENERIC});
  });

  it("10: Paris ten minutes after a claim in London is refused generically", async () => {
    const london = dropRow({id: "2001", groupId: "g-london", pubkey: "pkL", lat: 51.5074, lng: -0.1278, country: "GB", opensAt: NOW_S - 3_600, expiresAt: NOW_S + 86_400});
    const t = await setup({}, [london]);
    const p = await t.person();
    await t.store.insertClaim({id: "old", dropId: "2001", groupId: "g-london", wallet: p.wallet.address, device: "another-phone", status: "paid", reason: null, createdAt: NOW_S - 600, updatedAt: NOW_S, paidSig: null, network: null, coarseLat: null, coarseLng: null});
    expect(await t.claim(p)).toMatchObject({ok: false, message: GENERIC});
    expect(t.store.attempts.at(-1)!.reason).toMatch(/^10:/);
  });
});

describe("check 11: rate limits", () => {
  it("at most 10 attempts an hour from one IP on ordinary drops, checked before any lookup", async () => {
    // Ten attempts from one IP: four refusals and six that had to wait. Crowd-event drops allow 200.
    const t2 = await setup({tier: "team"});
    const p = await t2.person();
    for (let i = 0; i < 4; i++) await t2.claim(p, {readings: readingsAt({lat: 0, lng: 0}, NOW_MS)});
    for (let i = 0; i < 6; i++) await t2.claim(await t2.person(), {}, t2.drop.id, {network: async () => ({ok: false, wait: true, reason: "down"})});
    const before = t2.calls.network;
    expect(await t2.claim(await t2.person())).toMatchObject({ok: false, status: 429, message: expect.stringMatching(/Too many tries/)});
    expect(t2.calls.network).toBe(before);
  });

  it("five failures lock out the wallet even from another IP; unproven wallets are not counted", async () => {
    const t = await setup();
    const p = await t.person();
    const outside = readingsAt({lat: PARIS.lat + 0.002, lng: PARIS.lng}, NOW_MS);
    for (let i = 0; i < 5; i++) expect((await t.claim(p, {readings: outside}, t.drop.id, {ip: `92.184.1.${10 + i}`})).ok).toBe(false);
    expect(await t.claim(p, {}, t.drop.id, {ip: "92.184.2.1"})).toMatchObject({ok: false, status: 429, message: expect.stringMatching(/failed tries/)});
    // A stranger's bad signatures naming someone's wallet never lock that wallet out.
    const victim = await t.person();
    for (let i = 0; i < 6; i++) {
      const b = await t.body(victim);
      await submitClaim(t.drop.id, {...b, signature: new TestWallet().sign(b.message)}, t.deps({ip: `92.184.3.${i}`}));
    }
    expect(await t.claim(victim, {}, t.drop.id, {ip: "92.184.4.1"})).toMatchObject({ok: true});
  });

  it("refuses when no client IP can be trusted", async () => {
    const t = await setup();
    expect(await t.claim(await t.person(), {}, t.drop.id, {ip: null})).toMatchObject({ok: false, message: GENERIC});
  });
});

describe("daily caps across all drops", () => {
  it("a fourth claim in a day is refused", async () => {
    const extra = [2, 3, 4].map((n) => dropRow({id: `300${n}`, groupId: `g300${n}`, pubkey: `pk300${n}`, opensAt: NOW_S - 3_600, expiresAt: NOW_S + 86_400}));
    const t = await setup({}, extra);
    const p = await t.person();
    for (const id of [t.drop.id, "3002", "3003"]) expect((await t.claim(p, {}, id)).ok).toBe(true);
    expect(await t.claim(p, {}, "3004")).toMatchObject({ok: false, status: 429, message: expect.stringMatching(/limit of 3/)});
  });
});

describe("holding Christmas Coin", () => {
  const COIN = "Coin111111111111111111111111111111111111111";
  it("the server reads the wallet's balance at the claim, and refuses one below the minimum", async () => {
    const t = await setup();
    await t.store.setConditions(t.drop.groupId, {hold: {mint: COIN, minimum: "1000", mode: "claim"}, xOnly: false, allowlist: false}, NOW_S);
    const asked: string[] = [];
    const holding = (amount: bigint) => async (wallet: string, mint: string) => {
      asked.push(`${wallet}:${mint}`);
      return amount;
    };
    const holdLabel = async () => "at least 1,000 XMAS";
    const p = await t.person();
    expect(await t.claim(p, {}, t.drop.id, {holding: holding(999n), holdLabel})).toMatchObject({ok: false, message: expect.stringMatching(/holding at least 1,000 XMAS/)});
    expect(asked).toEqual([`${p.wallet.address}:${COIN}`]);
    expect(await t.claim(p, {}, t.drop.id, {holding: holding(1_000n), holdLabel})).toMatchObject({ok: true, claimStatus: "queued"});
  });

  it("an unreadable balance makes the claim wait instead of paying", async () => {
    const t = await setup();
    await t.store.setConditions(t.drop.groupId, {hold: {mint: COIN, minimum: "1", mode: "claim"}, xOnly: false, allowlist: false}, NOW_S);
    const r = await t.claim(await t.person(), {}, t.drop.id, {holding: async () => null});
    expect(r).toMatchObject({ok: false, message: expect.stringMatching(/try again in a minute/)});
    expect([...t.store.claims.values()]).toHaveLength(0);
  });

  it("needs $20 worth at today's price, saves that amount on the claim, and waits when there is no price", async () => {
    const t = await setup();
    await t.store.setConditions(t.drop.groupId, {hold: {mint: COIN, minimum: "1", mode: "claim"}, xOnly: false, allowlist: false}, NOW_S);
    const floor = async () => ({minimum: "20000000", usd: 20});
    const p = await t.person();
    expect(await t.claim(p, {}, t.drop.id, {holding: async () => 19_999_999n, holdFloor: floor})).toMatchObject({ok: false});
    expect(await t.claim(p, {}, t.drop.id, {holding: async () => 5n, holdFloor: async () => null})).toMatchObject({ok: false, message: expect.stringMatching(/try again in a minute/)});
    expect(await t.claim(p, {}, t.drop.id, {holding: async () => 20_000_000n, holdFloor: floor})).toMatchObject({ok: true});
    expect([...t.store.claims.values()][0]?.holdRequired).toBe("20000000");
  });
});
