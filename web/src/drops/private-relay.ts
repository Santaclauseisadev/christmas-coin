/**
 * iCloud Private Relay. Safari on an iPhone with iCloud+ sends its traffic through Apple's relay, so
 * a claim arrives from a Cloudflare, Akamai or Fastly address that proxycheck rightly calls "vpn,
 * anonymous". Refusing every one of those would refuse a large share of iPhones.
 *
 * Unlike a VPN, Private Relay cannot be pointed at another country: Apple keeps the exit in the
 * user's own country, and publishes every exit range with its country at
 * https://mask-api.icloud.com/egress-ip-ranges.csv. So an address on Apple's list is not refused as
 * anonymous; it must instead be in the drop's country by Apple's own list. The GPS checks run as for
 * anyone; only the IP-distance comparisons are skipped, because a relay exit can sit in another
 * city of the same country.
 *
 * The list (~12 MB, ~285k ranges) is fetched once per instance, refreshed daily, and kept compact:
 * IPv4 starts and ends as Uint32, IPv6 as their top 64 bits (Apple's IPv6 prefixes are /64 or
 * shorter). A failed fetch keeps the previous list; with none, nothing counts as a relay and the
 * proxy checks refuse as usual.
 */
import {ipNumber} from "./ip";

export const RELAY_LIST_URL = "https://mask-api.icloud.com/egress-ip-ranges.csv";
const REFRESH_MS = 24 * 3_600_000;
const RETRY_MS = 10 * 60_000;

interface Table<T extends Uint32Array | BigUint64Array> {
  readonly start: T;
  readonly end: T;
  readonly country: Uint16Array;
}
export interface RelayIndex {
  readonly v4: Table<Uint32Array>;
  readonly v6: Table<BigUint64Array>;
  readonly countries: readonly string[];
  readonly size: number;
}

/** Parses Apple's CSV (`prefix,country,region,city,`). Exported for tests. */
export function parseRelayList(csv: string): RelayIndex {
  const countries: string[] = [];
  const codeOf = new Map<string, number>();
  const v4: [number, number, number][] = [];
  const v6: [bigint, bigint, number][] = [];
  for (const line of csv.split("\n")) {
    const [prefix, cc] = line.split(",", 3);
    if (!prefix || !cc || !/^[A-Z]{2}$/.test(cc)) continue;
    const [base, bitsText] = prefix.split("/");
    const n = ipNumber(base ?? "");
    const bits = Number(bitsText);
    if (n === null || !Number.isInteger(bits)) continue;
    let code = codeOf.get(cc);
    if (code === undefined) {
      code = countries.push(cc) - 1;
      codeOf.set(cc, code);
    }
    if (n.v6) {
      if (bits < 0 || bits > 64) continue;
      const top = n.value >> 64n;
      const span = (1n << BigInt(64 - bits)) - 1n;
      v6.push([top & ~span, top | span, code]);
    } else {
      if (bits < 0 || bits > 32) continue;
      const span = 2 ** (32 - bits) - 1;
      const start = Number(n.value) - (Number(n.value) % (span + 1));
      v4.push([start, start + span, code]);
    }
  }
  v4.sort((a, b) => a[0] - b[0]);
  v6.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return {
    v4: {start: Uint32Array.from(v4, (r) => r[0]), end: Uint32Array.from(v4, (r) => r[1]), country: Uint16Array.from(v4, (r) => r[2])},
    v6: {start: BigUint64Array.from(v6, (r) => r[0]), end: BigUint64Array.from(v6, (r) => r[1]), country: Uint16Array.from(v6, (r) => r[2])},
    countries,
    size: v4.length + v6.length,
  };
}

/** The last range starting at or before `x`, then a few before it (in case ranges nest). */
function find<T extends number | bigint>(start: ArrayLike<T>, end: ArrayLike<T>, x: T): number {
  let lo = 0;
  let hi = start.length - 1;
  let at = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (start[mid]! <= x) {
      at = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  for (let i = at; i >= 0 && i > at - 8; i--) if (end[i]! >= x) return i;
  return -1;
}

/** The country Apple lists for `ip` when it is a Private Relay exit, else null. */
export function relayCountry(index: RelayIndex, ip: string): string | null {
  const n = ipNumber(ip);
  if (n === null) return null;
  const i = n.v6 ? find(index.v6.start, index.v6.end, n.value >> 64n) : find(index.v4.start, index.v4.end, Number(n.value));
  if (i < 0) return null;
  return index.countries[(n.v6 ? index.v6.country : index.v4.country)[i]!] ?? null;
}

let current: {index: RelayIndex; at: number} | null = null;
let loading: Promise<void> | null = null;
let failedAt = 0;

export function clearRelayList(): void {
  current = null;
  loading = null;
  failedAt = 0;
}

async function load(fetchImpl: typeof fetch, now: number, log: (line: string) => void): Promise<void> {
  try {
    const r = await fetchImpl(RELAY_LIST_URL, {signal: AbortSignal.timeout(20_000), cache: "no-store"});
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const index = parseRelayList(await r.text());
    if (index.size < 1_000) throw new Error(`only ${index.size} ranges`);
    current = {index, at: now};
  } catch (e) {
    failedAt = now;
    log(`xmas drops: iCloud Private Relay list not loaded (${e instanceof Error ? e.message : String(e)}); relay addresses are treated as any other`);
  }
}

/** Apple's list, loaded on first use and refreshed daily; null while none has ever loaded. */
export async function relayList(opts: {fetchImpl?: typeof fetch | undefined; now?: number; log?: ((line: string) => void) | undefined} = {}): Promise<RelayIndex | null> {
  const now = opts.now ?? Date.now();
  const stale = current === null || now - current.at > REFRESH_MS;
  if (stale && loading === null && now - failedAt > RETRY_MS) {
    loading = load(opts.fetchImpl ?? fetch, now, opts.log ?? ((l) => process.stderr.write(`${l}\n`))).finally(() => {
      loading = null;
    });
  }
  // The first load is waited for; a refresh runs behind the list already held.
  if (current === null && loading !== null) await loading;
  return current?.index ?? null;
}
