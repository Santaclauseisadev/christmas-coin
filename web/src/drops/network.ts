/**
 * The network checks (checks 6 and 7): is the claimer's IP a VPN, proxy, Tor exit or a data
 * centre, and where is it?
 *
 * Two services: proxycheck.io (v3, `PROXYCHECK_API_KEY`, required) and ipapi.is
 * (`IPAPI_IS_API_KEY`, optional). With both configured, both must say clean and both must place
 * the IP in the drop's country within 500 km. Without the ipapi.is key, proxycheck decides alone
 * and that is logged once. If a service is down or refuses, the claim waits: "unavailable" is never
 * read as "clean".
 *
 * Answers are cached per IP for 24 hours (in memory, per instance), so a crowd behind one network
 * costs one lookup; failures are never cached.
 */
import {distanceM, type Point} from "./geo";
import {isPrivateIp} from "./ip";
import {relayCountry, relayList} from "./private-relay";

export interface IpFacts {
  readonly source: "proxycheck" | "ipapi";
  readonly country: string | null;
  readonly lat: number | null;
  readonly lng: number | null;
  readonly asn: string | null;
  /** The network's kind as the service names it (Residential, Wireless, Business, hosting, ...). */
  readonly type: string | null;
  /** Why the service says this is not a clean network, or null when clean. */
  readonly flagged: string | null;
}

export type IpLookup = {ok: true; facts: IpFacts} | {ok: false; reason: string};

type Fetch = typeof fetch;

/** A risk score at or above this (proxycheck's 0-100) refuses on its own. */
export const PROXYCHECK_MAX_RISK = 80;
const BLOCKED_TYPE = /hosting|vpn|tor|proxy|socks|compromised|data ?cent/i;

const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Reads proxycheck.io v3's answer for `ip`. Exported for tests. */
export function readProxycheck(ip: string, body: unknown): IpLookup {
  const b = body as Record<string, unknown> | null;
  const status = str(b?.status);
  if (status !== "ok" && status !== "warning") return {ok: false, reason: `proxycheck status ${status ?? "missing"}`};
  const r = b?.[ip] as Record<string, unknown> | undefined;
  const d = r?.detections as Record<string, unknown> | undefined;
  if (r === undefined || d === undefined) return {ok: false, reason: "proxycheck answer has no detections"};
  const net = (r.network ?? {}) as Record<string, unknown>;
  const loc = (r.location ?? {}) as Record<string, unknown>;
  const type = str(net.type);
  const flags = (["proxy", "vpn", "tor", "hosting", "compromised", "anonymous"] as const).filter((k) => d[k] === true);
  const risk = num(d.risk) ?? 0;
  let flagged: string | null = null;
  if (flags.length > 0) flagged = `proxycheck: ${flags.join(", ")}`;
  else if (type !== null && BLOCKED_TYPE.test(type)) flagged = `proxycheck: network type ${type}`;
  else if (risk >= PROXYCHECK_MAX_RISK) flagged = `proxycheck: risk ${risk}`;
  return {
    ok: true,
    facts: {source: "proxycheck", country: str(loc.country_code)?.toUpperCase() ?? null, lat: num(loc.latitude), lng: num(loc.longitude), asn: str(net.asn), type, flagged},
  };
}

/** Reads ipapi.is's answer. Exported for tests. */
export function readIpapi(body: unknown): IpLookup {
  const b = body as Record<string, unknown> | null;
  if (b === null || typeof b !== "object" || typeof b.is_vpn !== "boolean") return {ok: false, reason: `ipapi.is answer malformed${str(b?.error) ? `: ${str(b?.error)}` : ""}`};
  const company = (b.company ?? {}) as Record<string, unknown>;
  const asn = (b.asn ?? {}) as Record<string, unknown>;
  const loc = (b.location ?? {}) as Record<string, unknown>;
  const flags = (["is_vpn", "is_proxy", "is_tor", "is_datacenter", "is_bogon"] as const).filter((k) => b[k] === true);
  const type = str(company.type) ?? str(asn.type);
  let flagged: string | null = null;
  if (flags.length > 0) flagged = `ipapi: ${flags.join(", ")}`;
  else if (str(company.type) === "hosting" || str(asn.type) === "hosting") flagged = "ipapi: hosting network";
  return {
    ok: true,
    facts: {
      source: "ipapi",
      country: str(loc.country_code)?.toUpperCase() ?? null,
      lat: num(loc.latitude),
      lng: num(loc.longitude),
      asn: asn.asn === undefined ? null : `AS${String(asn.asn).replace(/^AS/i, "")}`,
      type,
      flagged,
    },
  };
}

export async function proxycheckLookup(ip: string, key: string, fetchImpl: Fetch = fetch): Promise<IpLookup> {
  try {
    const r = await fetchImpl(`https://proxycheck.io/v3/${encodeURIComponent(ip)}?key=${encodeURIComponent(key)}`, {signal: AbortSignal.timeout(6_000), cache: "no-store"});
    if (!r.ok) return {ok: false, reason: `proxycheck HTTP ${r.status}`};
    return readProxycheck(ip, await r.json());
  } catch {
    return {ok: false, reason: "proxycheck unreachable"};
  }
}

export async function ipapiLookup(ip: string, key: string, fetchImpl: Fetch = fetch): Promise<IpLookup> {
  try {
    const r = await fetchImpl(`https://api.ipapi.is/?q=${encodeURIComponent(ip)}&key=${encodeURIComponent(key)}`, {signal: AbortSignal.timeout(6_000), cache: "no-store"});
    if (!r.ok) return {ok: false, reason: `ipapi.is HTTP ${r.status}`};
    return readIpapi(await r.json());
  } catch {
    return {ok: false, reason: "ipapi.is unreachable"};
  }
}

/** Every service's facts, or why the check has to wait. */
export type NetworkFacts =
  | {
      ok: true;
      facts: readonly IpFacts[];
      secondOpinion: boolean;
      /** The country Apple lists when the IP is an iCloud Private Relay exit (see `private-relay.ts`). */
      relay?: string | null;
    }
  | {ok: false; wait: true; reason: string};

const TTL_MS = 24 * 3_600_000;
const cache = new Map<string, {at: number; facts: IpFacts}>();
let warnedSingle = false;

export function clearNetworkCache(): void {
  cache.clear();
}

async function cached(key: string, now: number, look: () => Promise<IpLookup>): Promise<IpLookup> {
  const hit = cache.get(key);
  if (hit !== undefined && now - hit.at < TTL_MS) return {ok: true, facts: hit.facts};
  const r = await look();
  if (r.ok) {
    if (cache.size > 50_000) cache.clear();
    cache.set(key, {at: now, facts: r.facts});
  }
  return r;
}

/** Looks the IP up with every configured service. */
export async function lookupNetwork(
  ip: string,
  opts: {
    env?: Readonly<Record<string, string | undefined>>;
    fetchImpl?: Fetch;
    now?: number;
    log?: (line: string) => void;
    /** The Private Relay country lookup; defaults to Apple's published list. */
    relay?: (ip: string) => Promise<string | null>;
  } = {},
): Promise<NetworkFacts> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  const pcKey = env.PROXYCHECK_API_KEY?.trim();
  const ipapiKey = env.IPAPI_IS_API_KEY?.trim();
  if (!pcKey) return {ok: false, wait: true, reason: "PROXYCHECK_API_KEY is not set"};
  if (!ipapiKey && !warnedSingle) {
    warnedSingle = true;
    (opts.log ?? ((l) => process.stderr.write(`${l}\n`)))("xmas drops: IPAPI_IS_API_KEY is not set; the network check runs on proxycheck.io alone (no second opinion).");
  }
  const [pc, ia] = await Promise.all([
    cached(`pc:${ip}`, now, () => proxycheckLookup(ip, pcKey, opts.fetchImpl)),
    ipapiKey ? cached(`ia:${ip}`, now, () => ipapiLookup(ip, ipapiKey, opts.fetchImpl)) : Promise.resolve(null),
  ]);
  if (!pc.ok) return {ok: false, wait: true, reason: pc.reason};
  if (ia !== null && !ia.ok) return {ok: false, wait: true, reason: ia.reason};
  const facts = ia === null ? [pc.facts] : [pc.facts, ia.facts];
  // Apple's list is only consulted for an address the services flag: a clean one needs no excuse.
  const relay = facts.some((f) => f.flagged !== null)
    ? await (opts.relay ?? (async (a: string) => {
        const index = await relayList({fetchImpl: opts.fetchImpl, now, log: opts.log});
        return index === null ? null : relayCountry(index, a);
      }))(ip)
    : null;
  return {ok: true, facts, secondOpinion: ia !== null, relay};
}

/** The IP must be within this of the drop (mobile networks place people loosely). */
export const MAX_IP_DISTANCE_M = 500_000;

export type NetworkVerdict = {ok: true} | {ok: false; check: 6 | 7; reason: string};

/**
 * Checks 6 and 7 over every service's facts: each must be clean, in the country, and near. An iCloud
 * Private Relay exit (`relay`, its country by Apple's list) is anonymous by design but cannot leave
 * the user's country, so it passes 6 and is held to the country alone.
 */
export function judgeNetwork(ip: string, facts: readonly IpFacts[], drop: Point & {country: string}, relay: string | null = null): NetworkVerdict {
  if (isPrivateIp(ip)) return {ok: false, check: 6, reason: "private or loopback address"};
  if (relay !== null) return relay === drop.country ? {ok: true} : {ok: false, check: 7, reason: `iCloud Private Relay exit in ${relay}, drop ${drop.country}`};
  for (const f of facts) if (f.flagged !== null) return {ok: false, check: 6, reason: f.flagged};
  for (const f of facts) {
    if (f.country === null) return {ok: false, check: 7, reason: `${f.source}: no country`};
    if (f.country !== drop.country) return {ok: false, check: 7, reason: `${f.source}: IP country ${f.country}, drop ${drop.country}`};
    if (f.lat === null || f.lng === null) return {ok: false, check: 7, reason: `${f.source}: no IP location`};
    const d = distanceM(drop, {lat: f.lat, lng: f.lng});
    if (d > MAX_IP_DISTANCE_M) return {ok: false, check: 7, reason: `${f.source}: IP ${Math.round(d / 1000)} km from the drop`};
  }
  return {ok: true};
}
