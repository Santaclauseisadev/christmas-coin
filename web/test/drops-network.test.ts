// @vitest-environment node
/** Checks 6 and 7 with fake IP-service answers, and which client IP is trusted. */
import {beforeEach, describe, expect, it, vi} from "vitest";
import {claimerIp, isCloudflare, isPrivateIp} from "@/drops/ip";
import {clearNetworkCache, judgeNetwork, lookupNetwork, readIpapi, readProxycheck} from "@/drops/network";
import {PARIS, ipFacts, ipapiBody, proxycheckBody} from "./drops-helpers";

const IP = "92.184.1.2";
const drop = {...PARIS, country: "FR"};

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), {status, headers: {"content-type": "application/json"}});

function fakeFetch(pc: () => Response | Promise<Response>, ia?: () => Response | Promise<Response>) {
  return vi.fn(async (url: string | URL | Request) => {
    const u = String(url);
    if (u.startsWith("https://proxycheck.io/v3/")) return pc();
    if (u.startsWith("https://api.ipapi.is/")) return ia ? ia() : reply({}, 500);
    throw new Error(`unexpected ${u}`);
  }) as unknown as typeof fetch;
}

describe("readProxycheck", () => {
  it("reads a clean mobile IP", () => {
    const r = readProxycheck(IP, proxycheckBody(IP));
    expect(r).toEqual({ok: true, facts: {source: "proxycheck", country: "FR", lat: 48.8566, lng: 2.3522, asn: "AS3215", type: "Wireless", flagged: null}});
  });

  it("flags VPN, proxy, Tor, hosting, compromised and anonymous", () => {
    for (const k of ["vpn", "proxy", "tor", "hosting", "compromised", "anonymous"]) {
      const r = readProxycheck(IP, proxycheckBody(IP, {detections: {[k]: true}}));
      expect(r.ok && r.facts.flagged).toContain(k);
    }
  });

  it("flags data-centre network types and high risk", () => {
    const h = readProxycheck(IP, proxycheckBody(IP, {type: "Hosting"}));
    expect(h.ok && h.facts.flagged).toMatch(/Hosting/);
    const r = readProxycheck(IP, proxycheckBody(IP, {detections: {risk: 85}}));
    expect(r.ok && r.facts.flagged).toMatch(/risk 85/);
    expect(readProxycheck(IP, proxycheckBody(IP, {type: "Residential", detections: {risk: 20}})).ok).toBe(true);
  });

  it("treats an error status or a missing answer as unavailable", () => {
    expect(readProxycheck(IP, {status: "denied", message: "key"}).ok).toBe(false);
    expect(readProxycheck(IP, {status: "ok"}).ok).toBe(false);
  });
});

describe("readIpapi", () => {
  it("reads a clean IP and flags VPN, proxy, Tor, data centre and hosting", () => {
    const ok = readIpapi(ipapiBody());
    expect(ok.ok && ok.facts.flagged === null && ok.facts.country === "FR" && ok.facts.asn === "AS3215").toBe(true);
    for (const k of ["is_vpn", "is_proxy", "is_tor", "is_datacenter"]) {
      const r = readIpapi(ipapiBody({[k]: true}));
      expect(r.ok && r.facts.flagged).toContain(k);
    }
    const hosting = readIpapi(ipapiBody({company: {type: "hosting"}}));
    expect(hosting.ok && hosting.facts.flagged).toMatch(/hosting/);
    expect(readIpapi({error: "quota"}).ok).toBe(false);
  });
});

describe("lookupNetwork", () => {
  beforeEach(() => clearNetworkCache());

  it("uses proxycheck alone when ipapi.is is not configured, and says so once", async () => {
    const log = vi.fn();
    const f = fakeFetch(() => reply(proxycheckBody(IP)));
    const r = await lookupNetwork(IP, {env: {PROXYCHECK_API_KEY: "k"}, fetchImpl: f, log});
    expect(r.ok && r.facts.length === 1 && !r.secondOpinion).toBe(true);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("asks both when both are configured", async () => {
    const f = fakeFetch(() => reply(proxycheckBody(IP)), () => reply(ipapiBody()));
    const r = await lookupNetwork(IP, {env: {PROXYCHECK_API_KEY: "k", IPAPI_IS_API_KEY: "k2"}, fetchImpl: f});
    expect(r.ok && r.facts.map((x) => x.source)).toEqual(["proxycheck", "ipapi"]);
  });

  it("waits (never passes) when a service is down or refuses", async () => {
    const down = await lookupNetwork(IP, {env: {PROXYCHECK_API_KEY: "k"}, fetchImpl: fakeFetch(() => Promise.reject(new Error("ECONNRESET")))});
    expect(down).toMatchObject({ok: false, wait: true});
    const ipapiDown = await lookupNetwork(IP, {env: {PROXYCHECK_API_KEY: "k", IPAPI_IS_API_KEY: "k2"}, fetchImpl: fakeFetch(() => reply(proxycheckBody(IP)), () => reply({}, 429))});
    expect(ipapiDown).toMatchObject({ok: false, wait: true});
    const noKey = await lookupNetwork(IP, {env: {}, fetchImpl: fakeFetch(() => reply(proxycheckBody(IP)))});
    expect(noKey).toMatchObject({ok: false, wait: true});
  });

  it("caches answers per IP for 24 hours, but never failures", async () => {
    let calls = 0;
    const f = fakeFetch(() => {
      calls++;
      return calls === 1 ? reply({}, 503) : reply(proxycheckBody(IP));
    });
    const env = {PROXYCHECK_API_KEY: "k"};
    expect((await lookupNetwork(IP, {env, fetchImpl: f, now: 0})).ok).toBe(false);
    expect((await lookupNetwork(IP, {env, fetchImpl: f, now: 1})).ok).toBe(true);
    expect((await lookupNetwork(IP, {env, fetchImpl: f, now: 2})).ok).toBe(true);
    expect(calls).toBe(2);
    await lookupNetwork(IP, {env, fetchImpl: f, now: 24 * 3_600_000 + 2});
    expect(calls).toBe(3);
  });
});

describe("judgeNetwork", () => {
  it("passes a clean IP in the drop's country within 500 km", () => {
    expect(judgeNetwork(IP, [ipFacts()], drop).ok).toBe(true);
  });

  it("check 6: any flag from any service refuses", () => {
    expect(judgeNetwork(IP, [ipFacts(), ipFacts({source: "ipapi", flagged: "ipapi: is_vpn"})], drop)).toMatchObject({ok: false, check: 6});
    expect(judgeNetwork("127.0.0.1", [ipFacts()], drop)).toMatchObject({ok: false, check: 6});
  });

  it("check 7: the country must match, on every service", () => {
    expect(judgeNetwork(IP, [ipFacts({country: "US"})], drop)).toMatchObject({ok: false, check: 7});
    expect(judgeNetwork(IP, [ipFacts(), ipFacts({source: "ipapi", country: "BE"})], drop)).toMatchObject({ok: false, check: 7});
  });

  it("check 7: the IP must be within 500 km (Paris claimer on French Wi-Fi in Nice is refused)", () => {
    expect(judgeNetwork(IP, [ipFacts({lat: 43.7, lng: 7.27})], drop)).toMatchObject({ok: false, check: 7});
    expect(judgeNetwork(IP, [ipFacts({lat: 47.22, lng: -1.55})], drop).ok).toBe(true); // Nantes, ~340 km
  });
});

describe("claimerIp", () => {
  const h = (xff: string, extra: Record<string, string> = {}) => new Headers({"x-forwarded-for": xff, ...extra});

  it("takes the address Cloudflare saw when the request came through Cloudflare", () => {
    expect(isCloudflare("172.70.1.1")).toBe(true);
    expect(isCloudflare("2606:4700::1")).toBe(true);
    expect(claimerIp(h("92.184.1.2, 172.70.1.1"))).toBe("92.184.1.2");
  });

  it("ignores addresses the client forged on the left", () => {
    expect(claimerIp(h("8.8.8.8, 92.184.1.2, 172.70.1.1"))).toBe("92.184.1.2");
    expect(claimerIp(h("1.2.3.4, 92.184.1.2"))).toBe("92.184.1.2");
  });

  it("does not trust CF-Connecting-IP on a direct request", () => {
    expect(claimerIp(h("92.184.1.2", {"cf-connecting-ip": "8.8.8.8"}))).toBe("92.184.1.2");
  });

  it("returns null when nothing trustworthy is there", () => {
    expect(claimerIp(new Headers())).toBeNull();
    expect(claimerIp(h("172.70.1.1"))).toBeNull();
    expect(claimerIp(h("garbage"))).toBeNull();
  });

  it("knows private addresses", () => {
    for (const ip of ["10.1.2.3", "192.168.0.1", "127.0.0.1", "::1", "fd00::1"]) expect(isPrivateIp(ip)).toBe(true);
    expect(isPrivateIp(IP)).toBe(false);
  });
});
