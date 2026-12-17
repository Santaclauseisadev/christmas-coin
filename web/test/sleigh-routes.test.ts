// @vitest-environment node
/**
 * The sleigh routes through their real handlers: pots stay out of the public drop list, the drop
 * page and claim nonces; a sleigh session comes from a signed message; spawning needs it; the team's
 * settings and overview need an admin.
 */
import {afterAll, beforeAll, describe, expect, it, vi} from "vitest";
import {Keypair} from "@solana/web3.js";
import {NextRequest} from "next/server";
import {MemoryDropsStore, setDropsStoreForTests} from "@/drops/store";
import {DEFAULT_SLEIGH_SETTINGS} from "@/drops/sleigh";
import {TestWallet, dropRow} from "./drops-helpers";

const SITE = "https://drops.example.org";
const store = new MemoryDropsStore();
const admin = new TestWallet();
const now = Math.floor(Date.now() / 1000);

const nonce = await import("@/app/api/drops/auth/nonce/route");
const adminSession = await import("@/app/api/drops/auth/session/route");
const listRoute = await import("@/app/api/drops/route");
const dropRoute = await import("@/app/api/drops/[id]/route");
const adminList = await import("@/app/api/drops/admin/route");
const sleighSession = await import("@/app/api/sleigh/session/route");
const status = await import("@/app/api/sleigh/route");
const spawn = await import("@/app/api/sleigh/spawn/route");
const sleighAdmin = await import("@/app/api/sleigh/admin/route");

function req(path: string, init: {method?: string; body?: unknown; cookie?: string} = {}) {
  const headers: Record<string, string> = {"content-type": "application/json", origin: SITE, "x-forwarded-for": "92.184.1.2"};
  if (init.cookie) headers.cookie = init.cookie;
  return new NextRequest(`${SITE}${path}`, {method: init.method ?? "POST", headers, ...(init.body === undefined ? {} : {body: JSON.stringify(init.body)})});
}
const params = (id: string) => ({params: Promise.resolve({id})});
const cookieOf = (r: Response) => (r.headers.get("set-cookie") ?? "").split(";")[0]!;

async function signed(wallet: TestWallet, purpose: "manage" | "sleigh") {
  const r = await nonce.POST(req("/api/drops/auth/nonce", {body: {wallet: wallet.address, purpose}}));
  const {message} = (await r.json()) as {message: string};
  return {message, signature: wallet.sign(message)};
}

beforeAll(async () => {
  vi.stubEnv("XMAS_DROPS_PROGRAM_ID", Keypair.generate().publicKey.toBase58());
  vi.stubEnv("XMAS_DROPS_SECRET", "test-root-secret-that-is-long-enough");
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", SITE);
  vi.stubEnv("XMAS_ADMIN_WALLETS", admin.address);
  vi.stubEnv("SOLANA_RPC_URL", "");
  setDropsStoreForTests(store);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  await store.insertDrops([
    dropRow({id: "8001", groupId: "pot", type: "sleigh_pot", tier: "sleigh", title: "Sleigh pot", lat: 0, lng: 0, country: "ZZ", opensAt: now - 3_600, expiresAt: now + 82_800}),
    dropRow({id: "8002", groupId: "real", opensAt: now - 60, expiresAt: now + 86_400}),
  ]);
});
afterAll(() => {
  setDropsStoreForTests(undefined);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("sleigh routes", () => {
  it("keep pots out of the public list, the nearby list, the drop page and claim sign-ins", async () => {
    const all = (await (await listRoute.GET(new NextRequest(`${SITE}/api/drops`))).json()) as {drops: {id: string}[]};
    expect(all.drops.map((d) => d.id)).toEqual(["8002"]);
    const near = (await (await listRoute.GET(new NextRequest(`${SITE}/api/drops?lat=0.0001&lng=0.0001&km=500`))).json()) as {drops: {id: string}[]};
    expect(near.drops).toEqual([]);
    expect((await dropRoute.GET(req("/api/drops/8001", {method: "GET"}), params("8001"))).status).toBe(404);
    const w = new TestWallet();
    expect((await nonce.POST(req("/api/drops/auth/nonce", {body: {wallet: w.address, purpose: "claim", dropId: "8001"}}))).status).toBe(404);
  });

  it("keep pots off the team's drop list too (they have their own page)", async () => {
    const s = await adminSession.POST(req("/api/drops/auth/session", {body: await signed(admin, "manage")}));
    const r = (await (await adminList.GET(req("/api/drops/admin", {method: "GET", cookie: cookieOf(s)}))).json()) as {drops: {id: string}[]};
    expect(r.drops.map((d) => d.id)).toEqual(["8002"]);
  });

  it("spawning needs a sleigh session; any wallet can open one with a signed message", async () => {
    const w = new TestWallet();
    expect((await spawn.POST(req("/api/sleigh/spawn", {body: {}}))).status).toBe(401);
    const s = await sleighSession.POST(req("/api/sleigh/session", {body: await signed(w, "sleigh")}));
    expect(s.status).toBe(200);
    const cookie = cookieOf(s);
    expect(cookie).toMatch(/^xmas_sleigh=/);
    expect(await (await sleighSession.GET(req("/api/sleigh/session", {method: "GET", cookie}))).json()).toEqual({signedIn: true, wallet: w.address});
    // A manage message doesn't open a sleigh session.
    expect((await sleighSession.POST(req("/api/sleigh/session", {body: await signed(w, "manage")}))).status).toBe(401);
    // Signed in, but sleigh drops are off by default.
    const r = await spawn.POST(req("/api/sleigh/spawn", {body: {}, cookie}));
    expect(r.status).toBe(409);
    expect(((await r.json()) as {error: string}).error).toMatch(/paused/);
  });

  it("settings and the overview are for admins only, and are validated", async () => {
    expect((await sleighAdmin.GET(req("/api/sleigh/admin", {method: "GET"}))).status).toBe(401);
    const s = await adminSession.POST(req("/api/drops/auth/session", {body: await signed(admin, "manage")}));
    const cookie = cookieOf(s);
    expect((await sleighAdmin.POST(req("/api/sleigh/admin", {body: {settings: {...DEFAULT_SLEIGH_SETTINGS, maxSpeedKmh: 200}}, cookie}))).status).toBe(400);
    expect((await sleighAdmin.POST(req("/api/sleigh/admin", {body: {settings: {...DEFAULT_SLEIGH_SETTINGS, enabled: true}}, cookie}))).status).toBe(200);
    const o = (await (await sleighAdmin.GET(req("/api/sleigh/admin", {method: "GET", cookie}))).json()) as {settings: {enabled: boolean}; pots: {id: string; left: number}[]};
    expect(o.settings.enabled).toBe(true);
    expect(o.pots.map((p) => p.id)).toEqual(["8001"]);
    const st = (await (await status.GET(req(`/api/sleigh?wallet=${admin.address}`, {method: "GET"}))).json()) as {enabled: boolean; pot: {id: string} | null; blocked: string | null};
    expect(st).toMatchObject({enabled: true, pot: {id: "8001"}, blocked: "Verify your X account first."});
  });
});
