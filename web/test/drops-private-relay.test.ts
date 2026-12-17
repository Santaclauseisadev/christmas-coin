// @vitest-environment node
/** iCloud Private Relay exits (owner's test, 2026-10-22): recognised by Apple's list, held to the country. */
import {beforeEach, describe, expect, it, vi} from "vitest";
import {clearNetworkCache, judgeNetwork, lookupNetwork} from "@/drops/network";
import {clearRelayList, parseRelayList, relayCountry, relayList, RELAY_LIST_URL} from "@/drops/private-relay";
import {ipFacts, proxycheckBody} from "./drops-helpers";

// Lines in the shape of Apple's egress-ip-ranges.csv, including the owner's Bristol test exit (Croydon).
const CSV = [
  "172.224.226.0/27,GB,GB-EN,London,",
  "172.224.226.52/31,GB,GB-EN,Bristol,",
  "104.28.0.0/24,FR,FR-IDF,Paris,",
  "2a09:bac2:3778::/45,GB,GB-CRY,Croydon,",
  "2a02:26f7:b3c0:4000::/64,DE,DE-BE,Berlin,",
  "not,a,line",
  "",
].join("\n");

const BRISTOL = {lat: 51.4545, lng: -2.5879, country: "GB"};
const OWNER_IP = "2a09:bac2:377d:294b::41d:4c";

describe("parseRelayList and relayCountry", () => {
  const index = parseRelayList(CSV);

  it("reads every well-formed range", () => {
    expect(index.size).toBe(5);
  });

  it("finds IPv4 and IPv6 exits by range, and nothing else", () => {
    expect(relayCountry(index, "172.224.226.17")).toBe("GB");
    expect(relayCountry(index, "172.224.226.53")).toBe("GB");
    expect(relayCountry(index, "172.224.226.54")).toBeNull();
    expect(relayCountry(index, "104.28.0.255")).toBe("FR");
    expect(relayCountry(index, OWNER_IP)).toBe("GB");
    expect(relayCountry(index, "2a09:bac2:3780::1")).toBeNull();
    expect(relayCountry(index, "2a02:26f7:b3c0:4000:ffff::1")).toBe("DE");
    expect(relayCountry(index, "2a02:26f7:b3c0:4001::1")).toBeNull();
    expect(relayCountry(index, "92.184.1.2")).toBeNull();
    expect(relayCountry(index, "nonsense")).toBeNull();
  });
});

describe("judgeNetwork with a relay exit", () => {
  const flagged = [ipFacts({country: "GB", lat: 51.37, lng: -0.1, flagged: "proxycheck: vpn, hosting, anonymous"})];

  it("passes a flagged Private Relay exit in the drop's country, whatever its city", () => {
    expect(judgeNetwork(OWNER_IP, flagged, BRISTOL, "GB")).toEqual({ok: true});
  });

  it("check 7: a relay exit in another country is refused", () => {
    expect(judgeNetwork(OWNER_IP, flagged, BRISTOL, "FR")).toMatchObject({ok: false, check: 7});
  });

  it("check 6: the same flags without a relay are refused as before", () => {
    expect(judgeNetwork(OWNER_IP, flagged, BRISTOL, null)).toMatchObject({ok: false, check: 6});
  });
});

describe("lookupNetwork and Apple's list", () => {
  beforeEach(() => {
    clearNetworkCache();
    clearRelayList();
  });

  const env = {PROXYCHECK_API_KEY: "k"};
  const fetchWith = (flags: Record<string, boolean>, list: () => Response) =>
    vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.startsWith("https://proxycheck.io/v3/")) return new Response(JSON.stringify(proxycheckBody(OWNER_IP, {detections: flags})));
      if (u === RELAY_LIST_URL) return list();
      throw new Error(`unexpected ${u}`);
    }) as unknown as typeof fetch;

  it("looks the relay up only for a flagged address", async () => {
    const relay = vi.fn(async () => "GB");
    const clean = await lookupNetwork(OWNER_IP, {env, fetchImpl: fetchWith({}, () => new Response("")), relay, log: () => {}});
    expect(clean.ok && clean.relay).toBeNull();
    expect(relay).not.toHaveBeenCalled();
    clearNetworkCache();
    const r = await lookupNetwork(OWNER_IP, {env, fetchImpl: fetchWith({vpn: true, anonymous: true}, () => new Response("")), relay, log: () => {}});
    expect(r.ok && r.relay).toBe("GB");
  });

  it("loads Apple's list once and uses it", async () => {
    const big = `${CSV}\n${Array.from({length: 1_200}, (_, i) => `10.${i >> 8}.${i & 255}.0/24,US,US-CA,X,`).join("\n")}`;
    const f = fetchWith({vpn: true}, () => new Response(big));
    const r = await lookupNetwork(OWNER_IP, {env, fetchImpl: f, log: () => {}});
    expect(r.ok && r.relay).toBe("GB");
    expect(await relayList({fetchImpl: f})).not.toBeNull();
    expect(vi.mocked(f).mock.calls.filter(([u]) => String(u) === RELAY_LIST_URL)).toHaveLength(1);
  });

  it("without the list, a flagged address is not a relay (refused as before)", async () => {
    const log = vi.fn();
    const r = await lookupNetwork(OWNER_IP, {env, fetchImpl: fetchWith({vpn: true}, () => new Response("", {status: 503})), log});
    expect(r.ok && r.relay).toBeNull();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Private Relay list not loaded"));
  });
});
