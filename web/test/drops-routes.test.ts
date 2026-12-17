// @vitest-environment node
/**
 * The drops API through its real route handlers: an admin signs in and prints single-use codes, a
 * claimer registers a passkey, signs in and claims through the claim route (proxycheck.io faked at
 * `fetch`), and the admin sees, reviews and exports the claim. The store is the memory store; the
 * signatures, passkey and checks are the real ones.
 */
import {afterAll, beforeAll, describe, expect, it, vi} from "vitest";
import {Keypair} from "@solana/web3.js";
import {NextRequest} from "next/server";
import {MemoryDropsStore, setDropsStoreForTests} from "@/drops/store";
import {SoftPasskey, TestWallet, dropRow, proxycheckBody, readingsAt} from "./drops-helpers";

const SITE = "https://drops.example.org";
const CLAIMER_IP = "92.184.1.2";
const PROGRAM_ID = Keypair.generate().publicKey.toBase58();
const store = new MemoryDropsStore();
const admin = new TestWallet();

const nonce = await import("@/app/api/drops/auth/nonce/route");
const session = await import("@/app/api/drops/auth/session/route");
const regOptions = await import("@/app/api/drops/passkey/register-options/route");
const register = await import("@/app/api/drops/passkey/register/route");
const challenge = await import("@/app/api/drops/passkey/challenge/route");
const claimRoute = await import("@/app/api/drops/[id]/claim/route");
const codesRoute = await import("@/app/api/drops/[id]/codes/route");
const codeRoute = await import("@/app/api/drops/[id]/code/route");
const manageRoute = await import("@/app/api/drops/[id]/manage/route");
const reviewRoute = await import("@/app/api/drops/[id]/review/route");
const pauseRoute = await import("@/app/api/drops/[id]/pause/route");
const dropRoute = await import("@/app/api/drops/[id]/route");
const listRoute = await import("@/app/api/drops/route");
const adminRoute = await import("@/app/api/drops/admin/route");
const createRoute = await import("@/app/api/drops/create/route");
const claimStatusRoute = await import("@/app/api/drops/claims/[claimId]/route");
const exportRoute = await import("@/app/api/drops/[id]/export/route");
const endRoute = await import("@/app/api/drops/[id]/end/route");
const closeRoute = await import("@/app/api/drops/[id]/close/route");
const pushRoute = await import("@/app/api/drops/push/route");

function req(path: string, init: {method?: string; body?: unknown; cookie?: string; ip?: string} = {}) {
  const headers: Record<string, string> = {"content-type": "application/json", origin: SITE, "x-forwarded-for": `8.8.8.8, ${init.ip ?? CLAIMER_IP}, 172.70.1.1`};
  if (init.cookie) headers.cookie = init.cookie;
  return new NextRequest(`${SITE}${path}`, {method: init.method ?? "POST", headers, ...(init.body === undefined ? {} : {body: JSON.stringify(init.body)})});
}
const params = (id: string) => ({params: Promise.resolve({id})});

const proxycheckCalls: string[] = [];

beforeAll(() => {
  vi.stubEnv("XMAS_DROPS_PROGRAM_ID", PROGRAM_ID);
  vi.stubEnv("XMAS_DROPS_SECRET", "test-root-secret-that-is-long-enough");
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", SITE);
  vi.stubEnv("XMAS_ADMIN_WALLETS", admin.address);
  vi.stubEnv("PROXYCHECK_API_KEY", "test-key");
  vi.stubEnv("IPAPI_IS_API_KEY", "");
  vi.stubEnv("SOLANA_RPC_URL", "");
  vi.stubEnv("XMAS_VAPID_PUBLIC_KEY", "");
  vi.stubEnv("NEXT_PUBLIC_VAPID_PUBLIC_KEY", "");
  setDropsStoreForTests(store);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.startsWith("https://proxycheck.io/v3/")) {
        const ip = decodeURIComponent(u.slice("https://proxycheck.io/v3/".length).split("?")[0]!);
        proxycheckCalls.push(ip);
        return Response.json(proxycheckBody(ip));
      }
      throw new Error(`unexpected fetch ${u}`);
    }),
  );
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterAll(() => {
  setDropsStoreForTests(undefined);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function signIn(wallet: TestWallet, purpose: "claim" | "manage", dropId?: string) {
  const r = await nonce.POST(req("/api/drops/auth/nonce", {body: {wallet: wallet.address, purpose, dropId}}));
  expect(r.status).toBe(200);
  const {message} = (await r.json()) as {message: string};
  return {message, signature: wallet.sign(message)};
}

async function sessionFor(wallet: TestWallet): Promise<{status: number; cookie: string}> {
  const r = await session.POST(req("/api/drops/auth/session", {body: await signIn(wallet, "manage")}));
  return {status: r.status, cookie: (r.headers.get("set-cookie") ?? "").split(";")[0]!};
}

describe("drops API", () => {
  const now = Math.floor(Date.now() / 1000);
  const drop = dropRow({id: "5001", creator: admin.address, type: "location_code", codeKind: "single_use", opensAt: now - 3_600, expiresAt: now + 86_400, claimLimit: 3});
  let cookie = "";
  let codes: {code: string; url: string}[] = [];

  it("is off without its configuration, at request time", async () => {
    vi.stubEnv("XMAS_DROPS_PROGRAM_ID", "");
    const r = await nonce.POST(req("/api/drops/auth/nonce", {body: {}}));
    expect(r.status).toBe(503);
    vi.stubEnv("XMAS_DROPS_PROGRAM_ID", PROGRAM_ID);
  });

  it("only wallets on the admin list get a session", async () => {
    const stranger = await sessionFor(new TestWallet());
    expect(stranger.status).toBe(403);
    expect(stranger.cookie).toBe("");
    const ok = await sessionFor(admin);
    expect(ok.status).toBe(200);
    cookie = ok.cookie;
    expect(cookie).toMatch(/^xmas_drops=/);
    const who = await session.GET(req("/api/drops/auth/session", {method: "GET", cookie}));
    expect(await who.json()).toEqual({signedIn: true, wallet: admin.address, admin: true});
  });

  it("one-tap sign-in: a nonce before the wallet is known, written and signed by the wallet, used once", async () => {
    const {createSiwsMessage} = await import("@/lib/siws");
    const f = (await (await nonce.POST(req("/api/drops/auth/nonce", {body: {purpose: "manage", oneTap: true}}))).json()) as {
      domain: string;
      statement: string;
      uri: string;
      nonce: string;
      issuedAt: string;
      expirationTime: string;
    };
    expect(f.domain).toBe("drops.example.org");
    const message = createSiwsMessage({domain: f.domain, address: admin.address, statement: f.statement, uri: f.uri, nonce: f.nonce, issuedAt: new Date(f.issuedAt), expirationTime: new Date(f.expirationTime)});
    const ok = await session.POST(req("/api/drops/auth/session", {body: {message, signature: admin.sign(message)}}));
    expect(await ok.json()).toEqual({signedIn: true, wallet: admin.address, admin: true});
    const again = await session.POST(req("/api/drops/auth/session", {body: {message, signature: admin.sign(message)}}));
    expect(again.status).toBe(401);
  });

  it("admin endpoints refuse anyone without the session, and a removed admin at once", async () => {
    expect((await manageRoute.GET(req(`/api/drops/${drop.id}/manage`, {method: "GET"}), params(drop.id))).status).toBe(401);
    expect((await createRoute.POST(req("/api/drops/create", {body: {}}))).status).toBe(401);
    vi.stubEnv("XMAS_ADMIN_WALLETS", "");
    expect((await adminRoute.GET(req("/api/drops/admin", {method: "GET", cookie}))).status).toBe(403);
    vi.stubEnv("XMAS_ADMIN_WALLETS", admin.address);
    // Without the quote key the create API says so instead of building anything.
    const c = await createRoute.POST(req("/api/drops/create", {body: {}, cookie}));
    expect(c.status).toBe(503);
    expect(((await c.json()) as {error: string}).error).toMatch(/XMAS_DROPS_QUOTE_KEY/);
  });

  it("prints single-use codes once, capped at the claim limit", async () => {
    await store.insertDrops([drop]);
    const c = await codesRoute.POST(req(`/api/drops/${drop.id}/codes`, {body: {count: 5}, cookie}), params(drop.id));
    expect(c.status).toBe(200);
    const body = (await c.json()) as {codes: {code: string; url: string}[]};
    expect(body.codes).toHaveLength(3);
    expect(body.codes[0]!.url).toBe(`${SITE}/d/${drop.id}#${body.codes[0]!.code}`);
    codes = body.codes;
    expect(JSON.stringify([...store.codes.keys()])).not.toContain(codes[0]!.code);
    expect((await codesRoute.POST(req(`/api/drops/${drop.id}/codes`, {body: {count: 1}, cookie}), params(drop.id))).status).toBe(409);
  });

  it("claimer: passkey, sign-in, claim, queued; the same code again is refused", async () => {
    const phone = new SoftPasskey("drops.example.org", SITE);
    const wallet = new TestWallet();
    await store.touchWallet(wallet.address, now - 3_600);
    const opts = (await (await regOptions.POST(req("/api/drops/passkey/register-options"))).json()) as {challenge: string};
    const reg = await register.POST(req("/api/drops/passkey/register", {body: {response: phone.register(opts.challenge)}}));
    expect(await reg.json()).toEqual({deviceId: phone.id});

    const claimOnce = async (code: string, who = wallet, device = phone) => {
      const ch = (await (await challenge.POST(req("/api/drops/passkey/challenge", {body: {deviceId: device.id}}))).json()) as {challenge: string};
      const signed = await signIn(who, "claim", drop.id);
      return claimRoute.POST(req(`/api/drops/${drop.id}/claim`, {body: {...signed, passkey: device.assert(ch.challenge), readings: readingsAt(drop, Date.now()), code}}), params(drop.id));
    };

    const ok = await claimOnce(codes[0]!.code);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({status: "queued", message: "On its way: about 3 minutes."});
    // proxycheck was asked about the client's own address, not the forged one on the left.
    expect(proxycheckCalls).toEqual([CLAIMER_IP]);

    const second = new TestWallet();
    await store.touchWallet(second.address, now - 3_600);
    const phone2 = new SoftPasskey("drops.example.org", SITE);
    const o2 = (await (await regOptions.POST(req("/api/drops/passkey/register-options"))).json()) as {challenge: string};
    await register.POST(req("/api/drops/passkey/register", {body: {response: phone2.register(o2.challenge)}}));
    const reused = await claimOnce(codes[0]!.code, second, phone2);
    expect(reused.status).toBe(409);
    expect(await reused.json()).toEqual({error: "That code has already been used.", retry: false});
  });

  it("public views never carry the secret; the admin sees counts and points, and a release goes back to the queue marked released", async () => {
    const pub = (await (await dropRoute.GET(req(`/api/drops/${drop.id}`, {method: "GET"}), params(drop.id))).json()) as {drop: Record<string, unknown>};
    expect(pub.drop).toMatchObject({id: drop.id, claimsLeft: 2});
    expect(JSON.stringify(pub)).not.toMatch(/rotatingSecret|secret|tier/i);
    const near = (await (await listRoute.GET(req(`/api/drops?lat=48.86&lng=2.3`, {method: "GET"}))).json()) as {drops: {id: string; distanceM: number}[]};
    expect(near.drops.map((d) => d.id)).toContain(drop.id);
    const world = (await (await listRoute.GET(req(`/api/drops`, {method: "GET"}))).json()) as {drops: {id: string}[]};
    expect(JSON.stringify(world)).not.toMatch(/secret|coarse/i);

    const list = (await (await adminRoute.GET(req("/api/drops/admin", {method: "GET", cookie}))).json()) as {drops: {id: string; stats: Record<string, number>}[]};
    expect(list.drops.find((d) => d.id === drop.id)!.stats).toEqual({paid: 0, queued: 1, held: 0, rejected: 0, claimers: 1, xVerified: 0});

    const m = (await (await manageRoute.GET(req(`/api/drops/${drop.id}/manage`, {method: "GET", cookie}), params(drop.id))).json()) as {
      claims: {counts: Record<string, number>; points: {lat: number}[]; recent: {id: string; wallet: string}[]};
      codesIssued: number;
      vaultLeft: string | null;
    };
    expect(m.claims.counts).toEqual({queued: 1, held: 0, paid: 0, rejected: 0});
    expect(m.claims.points).toHaveLength(1);
    expect(m.codesIssued).toBe(3);
    expect(m.vaultLeft).toBeNull(); // no chain in tests

    const claimId = m.claims.recent[0]!.id;
    expect((await reviewRoute.POST(req(`/api/drops/${drop.id}/review`, {body: {claimId, action: "release"}, cookie}), params(drop.id))).status).toBe(409);
    await store.setClaimStatus(claimId, ["queued"], "held", "review: one network", Math.floor(Date.now() / 1000));
    const rel = await reviewRoute.POST(req(`/api/drops/${drop.id}/review`, {body: {claimId, action: "release"}, cookie}), params(drop.id));
    expect(await rel.json()).toEqual({claimId, status: "queued"});
    const after = (await store.getClaim(claimId))!;
    expect(after.status).toBe("queued");
    expect(after.reason).toMatch(/^released/);

    const st = await claimStatusRoute.GET(req(`/api/drops/claims/${claimId}`, {method: "GET"}), {params: Promise.resolve({claimId})});
    expect(await st.json()).toEqual({status: "queued", paidSig: null, dropId: drop.id});
    expect((await claimStatusRoute.GET(req(`/api/drops/claims/nope`, {method: "GET"}), {params: Promise.resolve({claimId: "nope"})})).status).toBe(404);

    const csv = await exportRoute.GET(req(`/api/drops/${drop.id}/export`, {method: "GET", cookie}), params(drop.id));
    expect(csv.headers.get("content-type")).toMatch(/text\/csv/);
    const lines = (await csv.text()).trim().split("\n");
    expect(lines[0]).toBe("drop,wallet,x_account_id,claimed_at,status,payout_signature");
    expect(lines[1]).toContain(m.claims.recent[0]!.wallet);
    expect((await exportRoute.GET(req(`/api/drops/${drop.id}/export`, {method: "GET"}), params(drop.id))).status).toBe(401);
  });

  it("pausing stops claims at once; end and close need a chain", async () => {
    const p = await pauseRoute.POST(req(`/api/drops/${drop.id}/pause`, {body: {paused: true}, cookie}), params(drop.id));
    expect(await p.json()).toMatchObject({status: "paused", transaction: null});
    expect((await store.getDrop(drop.id))!.status).toBe("paused");
    await pauseRoute.POST(req(`/api/drops/${drop.id}/pause`, {body: {paused: false}, cookie}), params(drop.id));
    expect((await store.getDrop(drop.id))!.status).toBe("active");
    expect((await endRoute.POST(req(`/api/drops/${drop.id}/end`, {cookie}), params(drop.id))).status).toBe(503);
    expect((await closeRoute.POST(req(`/api/drops/${drop.id}/close`, {cookie}), params(drop.id))).status).toBe(503);
  });

  it("claims without a passkey: the wallet stands in for the phone", async () => {
    const w = new TestWallet();
    await store.touchWallet(w.address, now - 3_600);
    const claim = async (code: string) => {
      const signed = await signIn(w, "claim", drop.id);
      return claimRoute.POST(req(`/api/drops/${drop.id}/claim`, {body: {...signed, readings: readingsAt(drop, Date.now()), code}, ip: "92.184.1.3"}), params(drop.id));
    };
    expect((await claim(codes[1]!.code)).status).toBe(200);
    const row = [...store.claims.values()].find((c) => c.wallet === w.address)!;
    expect(row.device).toBe(`wallet:${w.address}`);
    expect((await claim(codes[2]!.code)).status).toBe(409);
  });

  it("push: off without a key; with one, a subscription is kept for the claim's wallet", async () => {
    expect(await (await pushRoute.GET()).json()).toEqual({publicKey: null});
    vi.stubEnv("NEXT_PUBLIC_VAPID_PUBLIC_KEY", "BPublicKeyForTests");
    expect(await (await pushRoute.GET()).json()).toEqual({publicKey: "BPublicKeyForTests"});
    const claim = [...store.claims.values()][0]!;
    const subscription = {endpoint: "https://push.example.org/abc", keys: {p256dh: "B".repeat(87), auth: "a".repeat(22)}};
    expect((await pushRoute.POST(req("/api/drops/push", {body: {claimId: claim.id, subscription: {...subscription, endpoint: "http://insecure"}}}))).status).toBe(400);
    expect((await pushRoute.POST(req("/api/drops/push", {body: {claimId: claim.id, subscription}}))).status).toBe(200);
    expect((await store.pushSubsFor(claim.wallet)).map((s) => s.endpoint)).toEqual([subscription.endpoint]);
    vi.stubEnv("NEXT_PUBLIC_VAPID_PUBLIC_KEY", "");
  });

  it("rotating drops: the screen gets the current code and seconds left", async () => {
    const {sealCodeSecret} = await import("@/drops/crypto");
    const {dropsRootSecret} = await import("@/drops/config");
    const {checkRotatingCode} = await import("@/drops/codes");
    const secret = Buffer.alloc(32, 3);
    const rot = dropRow({id: "5002", pubkey: "pk5002", creator: admin.address, type: "location_code", codeKind: "rotating", rotatingSecret: sealCodeSecret(dropsRootSecret()!, "5002", secret)});
    await store.insertDrops([rot]);
    const r = (await (await codeRoute.GET(req(`/api/drops/5002/code`, {method: "GET", cookie}), params("5002"))).json()) as {code: string; url: string; secondsLeft: number};
    expect(checkRotatingCode(secret, r.code, Math.floor(Date.now() / 1000))).toBe(true);
    expect(r.url).toBe(`${SITE}/d/5002#${r.code}`);
    expect(r.secondsLeft).toBeGreaterThan(0);
    expect(r.secondsLeft).toBeLessThanOrEqual(30);
    expect((await codeRoute.GET(req(`/api/drops/5002/code`, {method: "GET"}), params("5002"))).status).toBe(401);
  });
});
