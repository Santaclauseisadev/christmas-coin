// @vitest-environment node
/** Team drop creation: validation, fresh ids, the co-signed `create_drop` transaction, and confirmation. */
import {describe, expect, it} from "vitest";
import {randomBytes} from "node:crypto";
import {Keypair, Transaction} from "@solana/web3.js";
import {freshDropId} from "@/drops/chain";
import {ABANDON_SECS, HOLD_REQUIRED, confirmDrop, prepareCreate, validateDropRequest, type ChainReads, type CreateDeps} from "@/drops/create";
import {EXT, SPL_TOKEN, TOKEN_2022} from "@/drops/mint";
import {DROPS_DISCRIMINATORS, dropAddress} from "@/drops/program";
import {MemoryDropsStore} from "@/drops/store";

const PROGRAM = Keypair.generate().publicKey;
const NOW = 1_800_000_000;
const SOL_MINT = "11111111111111111111111111111111";
const quoteKey = Keypair.generate();
const creatorKey = Keypair.generate();
const creator = creatorKey.publicKey.toBase58();
const mint = Keypair.generate().publicKey;
const treasury = Keypair.generate().publicKey;
/** Christmas Coin: the token every drop's claimers must hold. */
const coin = Keypair.generate().publicKey;

function mintData(ext: [number, Buffer][] = []): Buffer {
  const d = Buffer.alloc(82);
  d[44] = 6;
  d[45] = 1;
  if (ext.length === 0) return d;
  const tlv = ext.map(([t, v]) => {
    const h = Buffer.alloc(4);
    h.writeUInt16LE(t, 0);
    h.writeUInt16LE(v.length, 2);
    return Buffer.concat([h, v]);
  });
  return Buffer.concat([d, Buffer.alloc(165 - 82), Buffer.from([1]), ...tlv]);
}

function fakeChain(over: Partial<ChainReads> & {landed?: Set<string>} = {}): ChainReads & {landed: Set<string>} {
  const landed = over.landed ?? new Set<string>();
  return {
    landed,
    config: async () => ({admin: treasury, payoutAuthority: treasury, quoteAuthority: quoteKey.publicKey, treasury, paused: false}),
    mint: async () => ({owner: SPL_TOKEN, data: mintData()}),
    balance: async () => 10n ** 15n,
    existing: async (_c, ids) => ids.map((id) => landed.has(id.toString())),
    lamports: async () => 10n ** 12n,
    blockhash: async () => ({blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 99}),
    ...over,
  };
}

const request = (over: Record<string, unknown> = {}) => ({
  type: "location_code",
  codeKind: "rotating",
  title: "Christmas market",
  mint: mint.toBase58(),
  amountPerClaim: "1000000",
  claimLimit: 100,
  opensAt: NOW,
  expiresAt: NOW + 86_400,
  lat: 48.85,
  lng: 2.29,
  country: "fr",
  radiusM: 100,
  conditions: {hold: {mint: coin.toBase58(), minimum: "1000000", mode: "claim"}},
  ...over,
});

function deps(over: Partial<CreateDeps> = {}): CreateDeps {
  return {store: new MemoryDropsStore(), chain: fakeChain(), creator, nowSecs: NOW, root: randomBytes(32), program: PROGRAM, quoteKey, allowDelegate: () => false, coinMint: null, ...over};
}

describe("validation", () => {
  it("accepts a good request, defaulting to the strict review tier", () => {
    const v = validateDropRequest(request(), NOW);
    expect(v.ok && v.value).toMatchObject({tier: "team", locations: [{country: "FR", claimLimit: 100}], codeKind: "rotating", amountPerClaim: 1_000_000n});
    const crowd = validateDropRequest(request({crowdEvent: true}), NOW);
    expect(crowd.ok && crowd.value.tier).toBe("event");
  });

  it("lists every problem in plain words", () => {
    const v = validateDropRequest(request({title: "", amountPerClaim: "0", claimLimit: 0, radiusM: 10, lat: 200, codeKind: "x", expiresAt: NOW + 60}), NOW);
    expect(v.ok).toBe(false);
    if (v.ok) return;
    expect(v.errors.join(" ")).toMatch(/name/);
    expect(v.errors.join(" ")).toMatch(/amount per claim/);
    expect(v.errors.join(" ")).toMatch(/claim limit/);
    expect(v.errors.join(" ")).toMatch(/radius/);
    expect(v.errors.join(" ")).toMatch(/pin/);
    expect(v.errors.join(" ")).toMatch(/kind of code/);
    expect(v.errors.join(" ")).toMatch(/15 minutes/);
  });

  it("takes SOL as the system program address", () => {
    const v = validateDropRequest(request({mint: "SOL"}), NOW);
    expect(v.ok && v.value.mint).toBe(SOL_MINT);
  });
});

describe("drop ids", () => {
  it("are never reused: not in the database and not on chain", async () => {
    const queue = [5n, 6n, 7n, 8n];
    const id = await freshDropId(
      async (x) => x === "5",
      async (x) => x === 6n || x === 7n,
      () => queue.shift()!,
    );
    expect(id).toBe(8n);
  });
});

describe("create → confirm", () => {
  it("reserves a pending drop and returns a transaction co-signed by the quote key, with no fee", async () => {
    const d = deps();
    const r = await prepareCreate(request(), d);
    if (!r.ok) throw new Error(r.errors.join(" "));
    const row = (await d.store.getDrop(r.value.drop.id))!;
    expect(row).toMatchObject({status: "pending", tier: "team", creator});
    expect(row.rotatingSecret).not.toBeNull();
    expect(r.value.drop.pubkey).toBe(dropAddress(PROGRAM, creatorKey.publicKey, BigInt(row.id)).toBase58());
    expect(r.value.deposit).toBe("100000000");
    const tx = Transaction.from(Buffer.from(r.value.transaction!, "base64"));
    const sigs = new Map(tx.signatures.map((s) => [s.publicKey.toBase58(), s.signature]));
    expect(sigs.get(quoteKey.publicKey.toBase58())).not.toBeNull();
    expect(sigs.get(creator)).toBeNull();
    expect(tx.feePayer?.equals(creatorKey.publicKey)).toBe(true);
    const ix = tx.instructions[0]!;
    expect(ix.data.subarray(0, 8).equals(DROPS_DISCRIMINATORS.createDrop)).toBe(true);
    // fee_lamports sits after drop_id, amount, limit, opens, ends and deposit.
    expect(ix.data.readBigUInt64LE(8 + 44)).toBe(0n);
    tx.partialSign(creatorKey);
    expect(tx.verifySignatures()).toBe(true);
  });

  it("stores the crowd-event tier only when asked", async () => {
    const d = deps();
    const r = await prepareCreate(request({crowdEvent: true}), d);
    if (!r.ok) throw new Error(r.errors.join(" "));
    expect((await d.store.getDrop(r.value.drop.id))!.tier).toBe("event");
  });

  it("SOL drops: no mint read, at least 0.001 SOL a claim, stored with the system program as mint, built as create_sol_drop", async () => {
    // Only Christmas Coin (the hold condition) is read; never a mint for the SOL prize.
    const chain = fakeChain({
      mint: async (m) => {
        if (!m.equals(coin)) throw new Error("a SOL drop must not read a mint");
        return {owner: SPL_TOKEN, data: mintData()};
      },
    });
    const tiny = await prepareCreate(request({mint: "SOL", amountPerClaim: "999999"}), deps({chain}));
    expect(tiny.ok === false && tiny.errors[0]).toMatch(/at least 0.001 SOL/);
    const poor = await prepareCreate(request({mint: "SOL", amountPerClaim: "10000000"}), deps({chain: {...chain, lamports: async () => 1_000_000n}}));
    expect(poor.ok === false && poor.errors[0]).toMatch(/holds 0.001 SOL/);
    const d = deps({chain});
    const r = await prepareCreate(request({mint: "SOL", amountPerClaim: "10000000"}), d);
    if (!r.ok) throw new Error(r.errors.join(" "));
    expect((await d.store.getDrop(r.value.drop.id))!.mint).toBe(SOL_MINT);
    const tx = Transaction.from(Buffer.from(r.value.transaction!, "base64"));
    expect(tx.instructions[0]!.data.subarray(0, 8).equals(DROPS_DISCRIMINATORS.createSolDrop)).toBe(true);
    expect(tx.instructions[0]!.keys).toHaveLength(6);
  });

  it("screens the mint: a transfer hook never; a permanent delegate only when listed", async () => {
    const hook = fakeChain({mint: async () => ({owner: TOKEN_2022, data: mintData([[EXT.transferHook, Buffer.alloc(64)]])})});
    const hooked = await prepareCreate(request(), deps({chain: hook}));
    expect(hooked.ok === false && hooked.errors[0]).toMatch(/transfer hook/);
    const delegate = fakeChain({mint: async () => ({owner: TOKEN_2022, data: mintData([[EXT.permanentDelegate, Buffer.alloc(32, 7)]])})});
    const refused = await prepareCreate(request(), deps({chain: delegate}));
    expect(refused.ok === false && refused.errors[0]).toMatch(/permanent delegate/);
    const allowed = await prepareCreate(request(), deps({chain: delegate, allowDelegate: (m) => m === mint.toBase58()}));
    expect(allowed.ok).toBe(true);
    if (allowed.ok) expect(allowed.value.notes.join(" ")).toMatch(/permanent delegate/);
  });

  it("refuses when drops are paused on chain, the quote key doesn't match, or the wallet is short", async () => {
    expect(await prepareCreate(request(), deps({chain: fakeChain({config: async () => ({admin: treasury, payoutAuthority: treasury, quoteAuthority: quoteKey.publicKey, treasury, paused: true})})}))).toMatchObject({ok: false, status: 503});
    expect(await prepareCreate(request(), deps({chain: fakeChain({config: async () => ({admin: treasury, payoutAuthority: treasury, quoteAuthority: treasury, treasury, paused: false})})}))).toMatchObject({ok: false, status: 503});
    const store = new MemoryDropsStore();
    const poor = await prepareCreate(request(), deps({store, chain: fakeChain({balance: async () => 10n})}));
    expect(poor.ok === false && poor.errors[0]).toMatch(/needs 100000000/);
    expect((await store.allDrops()).length).toBe(0);
  });

  it("rebuilds a pending drop for its creator, activates it once landed, abandons it if it never lands", async () => {
    const chain = fakeChain();
    const d = deps({chain});
    const first = await prepareCreate(request(), d);
    if (!first.ok) throw new Error("create");
    const id = first.value.drop.id;
    expect(await prepareCreate({dropId: id}, {...d, creator: Keypair.generate().publicKey.toBase58()})).toMatchObject({ok: false, status: 404});
    const again = await prepareCreate({dropId: id}, {...d, nowSecs: NOW + 60});
    expect(again.ok && again.value.transaction).toBeTruthy();
    expect(await prepareCreate({dropId: id}, {...d, nowSecs: NOW + 11 * 60})).toMatchObject({ok: false, status: 410});

    expect(await confirmDrop(id, {store: d.store, chain, nowSecs: NOW + 60})).toMatchObject({ok: true, value: {status: "pending"}});
    chain.landed.add(id);
    expect(await confirmDrop(id, {store: d.store, chain, nowSecs: NOW + 60})).toMatchObject({ok: true, value: {status: "active"}});

    const other = await prepareCreate(request(), d);
    if (!other.ok) throw new Error("create");
    expect(await confirmDrop(other.value.drop.id, {store: d.store, chain, nowSecs: NOW + ABANDON_SECS + 1})).toMatchObject({ok: true, value: {status: "abandoned"}});
    expect(await d.store.dropIdTaken(other.value.drop.id)).toBe(true);
  });
});

describe("every drop is for Christmas Coin holders", () => {
  it("refuses a request without a hold condition, in validation and at creation", async () => {
    const v = validateDropRequest(request({conditions: undefined}), NOW);
    expect(v.ok === false && v.errors.join(" ")).toBe(HOLD_REQUIRED);
    const onlyX = validateDropRequest(request({conditions: {xOnly: true}}), NOW);
    expect(onlyX.ok === false && onlyX.errors.join(" ")).toMatch(/Christmas Coin/);
    const d = deps();
    const r = await prepareCreate(request({conditions: null}), d);
    expect(r.ok === false && r.status).toBe(400);
    expect(r.ok === false && r.errors.join(" ")).toMatch(/contract address/);
  });

  it("stores the hold condition with the drop", async () => {
    const d = deps();
    const r = await prepareCreate(request(), d);
    if (!r.ok) throw new Error(r.errors.join(" "));
    expect((await d.store.getConditions(r.value.groupId))?.conditions.hold).toEqual({mint: coin.toBase58(), minimum: "1000000", mode: "claim"});
  });

  it("checks the CA: the configured coin, a real token mint on chain, never SOL", async () => {
    const other = Keypair.generate().publicKey.toBase58();
    const wrong = await prepareCreate(request({conditions: {hold: {mint: other, minimum: "1", mode: "claim"}}}), deps({coinMint: coin.toBase58()}));
    expect(wrong.ok === false && wrong.errors[0]).toMatch(/must be Christmas Coin/);
    const right = await prepareCreate(request(), deps({coinMint: coin.toBase58()}));
    expect(right.ok).toBe(true);
    const sol = await prepareCreate(request({conditions: {hold: {mint: SOL_MINT, minimum: "1", mode: "claim"}}}), deps());
    expect(sol.ok === false && sol.errors[0]).toMatch(/not SOL/);
    // No account at the CA, or an account that isn't a token mint.
    const missing = await prepareCreate(request(), deps({chain: fakeChain({mint: async (m) => (m.equals(coin) ? null : {owner: SPL_TOKEN, data: mintData()})})}));
    expect(missing.ok === false && missing.errors[0]).toMatch(/contract address didn't check out: No token mint/);
    const notMint = await prepareCreate(request(), deps({chain: fakeChain({mint: async (m) => ({owner: m.equals(coin) ? Keypair.generate().publicKey : SPL_TOKEN, data: mintData()})})}));
    expect(notMint.ok === false && notMint.errors[0]).toMatch(/contract address didn't check out/);
    const t22 = await prepareCreate(request(), deps({chain: fakeChain({mint: async (m) => ({owner: m.equals(coin) ? TOKEN_2022 : SPL_TOKEN, data: mintData()})})}));
    expect(t22.ok).toBe(true);
  });
});

describe("several places and prizes", () => {
  it("makes one pending row per place and prize, sharing a group, and confirms them together", async () => {
    const d = deps();
    const r = await prepareCreate(
      request({
        lat: undefined,
        lng: undefined,
        locations: [
          {lat: 48.85, lng: 2.29, country: "fr", radiusM: 100},
          {lat: 48.86, lng: 2.3, country: "fr", radiusM: 150},
        ],
        allowXMulti: true,
        assets: [
          {mint: "SOL", amountPerClaim: "10000000", claims: 20},
          {mint: mint.toBase58(), amountPerClaim: "5", claims: 30},
        ],
      }),
      d,
    );
    if (!r.ok) throw new Error(r.errors.join(" "));
    expect(r.value.drops.map((x) => [x.place, x.asset])).toEqual([
      [0, 0],
      [0, 1],
      [1, 0],
      [1, 1],
    ]);
    const rows = await d.store.dropsByGroup(r.value.groupId);
    expect(rows.every((x) => x.status === "pending" && x.allowXMulti === true)).toBe(true);
    expect(rows.map((x) => x.claimLimit).sort()).toEqual([20, 20, 30, 30]);
    expect(r.value.transactions.length).toBeGreaterThan(0);
    const chain = d.chain as ReturnType<typeof fakeChain>;
    for (const x of r.value.drops) chain.landed.add(x.id);
    const c = await confirmDrop({groupId: r.value.groupId}, {...d, nowSecs: NOW + 10});
    expect(c.ok && c.value.drops.every((x) => x.status === "active")).toBe(true);
  });

  it("refuses several places sharing one X rule with a single place, and two NFT prizes", () => {
    const one = validateDropRequest(request({allowXMulti: true}), NOW);
    expect(one.ok && one.value.allowXMulti).toBe(false);
    const nfts = validateDropRequest(
      request({assets: [{mint: "", amountPerClaim: "1", claims: 5, nft: {name: "A"}}, {mint: "", amountPerClaim: "1", claims: 5, nft: {name: "B"}}], imageUrl: `https://abc.public.blob.vercel-storage.com/drops/${"a".repeat(64)}.webp`}),
      NOW,
    );
    expect(nfts.ok).toBe(false);
  });
});
