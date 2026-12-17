/**
 * The claimer's IP address, as far as it can be trusted.
 *
 * Each proxy in front of the app (Cloudflare, then the host's load balancer) appends the address it
 * saw to `X-Forwarded-For`. Anything further left was written by the client and can be forged,
 * which matters here: a forged clean IP in the right city would pass the network checks. So the
 * address is read from the right:
 *
 *   - the rightmost entry is whoever connected to the host;
 *   - if that is one of Cloudflare's published ranges, the request came through Cloudflare, and the
 *     entry before it (what Cloudflare saw) is the client;
 *   - otherwise (someone calling the host directly) the rightmost entry is the client.
 *
 * `CF-Connecting-IP` is not trusted on its own: a direct caller can set it.
 */
const CLOUDFLARE_V4 = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18",
  "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
  "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
];
const CLOUDFLARE_V6 = ["2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32"];

function v4(ip: string): bigint | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (m === null) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return parts.reduce((n, p) => (n << 8n) | BigInt(p), 0n);
}

function v6(ip: string): bigint | null {
  if (!ip.includes(":") || !/^[0-9a-fA-F:]+$/.test(ip)) return null;
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const groups = [...head, ...Array<string>(missing).fill("0"), ...tail];
  if (groups.some((g) => !/^[0-9a-fA-F]{1,4}$/.test(g))) return null;
  return groups.reduce((n, g) => (n << 16n) | BigInt(parseInt(g, 16)), 0n);
}

function inCidr(ip: string, cidr: string): boolean {
  const [base, bitsText] = cidr.split("/");
  const bits = Number(bitsText);
  const isV6 = base!.includes(":");
  const a = isV6 ? v6(ip) : v4(ip);
  const b = isV6 ? v6(base!) : v4(base!);
  if (a === null || b === null) return false;
  const width = isV6 ? 128 : 32;
  const shift = BigInt(width - bits);
  return a >> shift === b >> shift;
}

export function isCloudflare(ip: string): boolean {
  return (ip.includes(":") ? CLOUDFLARE_V6 : CLOUDFLARE_V4).some((c) => inCidr(ip, c));
}

/** The address as a number (IPv4 or IPv6), or null when it is not one. */
export function ipNumber(ip: string): {v6: boolean; value: bigint} | null {
  const a = v4(ip);
  if (a !== null) return {v6: false, value: a};
  const b = v6(ip);
  return b === null ? null : {v6: true, value: b};
}

export function isIp(text: string): boolean {
  return v4(text) !== null || v6(text) !== null;
}

/** Private, loopback, link-local and similar addresses: never a real claimer's network. */
export function isPrivateIp(ip: string): boolean {
  if (v4(ip) !== null) {
    return ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8", "169.254.0.0/16", "100.64.0.0/10", "0.0.0.0/8"].some((c) => inCidr(ip, c));
  }
  return ["::1/128", "fc00::/7", "fe80::/10", "::/128"].some((c) => inCidr(ip, c));
}

/** The client's address (see the module note), or null when none can be read. */
export function claimerIp(headers: Headers): string | null {
  const chain = (headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((s) => s.trim().replace(/^::ffff:(?=\d+\.)/, ""))
    .filter((s) => s !== "");
  const last = chain.at(-1);
  if (last === undefined) {
    const real = headers.get("x-real-ip")?.trim();
    return real && isIp(real) ? real : null;
  }
  if (!isIp(last)) return null;
  if (isCloudflare(last)) {
    const before = chain.at(-2);
    return before !== undefined && isIp(before) ? before : null;
  }
  return last;
}
