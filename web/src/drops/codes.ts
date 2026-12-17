/**
 * The codes that prove a claimer stands at the spot.
 *
 *   Rotating:   HMAC-SHA256(per-drop secret, floor(t / 30)), the first 50 bits as 10 Crockford
 *               base32 characters. Accepted for its own 30 s window and the one before, so a
 *               screenshot is useless within a minute.
 *   Single-use: 128 random bits (26 characters). Only SHA-256 hashes are stored; each works once.
 *
 * A QR code is `https://<site>/d/<dropId>#<code>`: after the `#`, the code never reaches server
 * logs or link previews until the claim itself sends it.
 */
import {createHash, createHmac, randomBytes, timingSafeEqual} from "node:crypto";

export const WINDOW_SECS = 30;
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function base32(n: bigint, chars: number): string {
  let out = "";
  for (let i = 0; i < chars; i++) {
    out = ALPHABET[Number(n & 31n)] + out;
    n >>= 5n;
  }
  return out;
}

/** Upper case, without spaces or dashes; Crockford's look-alikes (O, I, L) read as 0 and 1. */
export function normaliseCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
}

export const windowOf = (nowSecs: number) => Math.floor(nowSecs / WINDOW_SECS);

export function rotatingCodeFor(secret: Buffer, window: number): string {
  const w = Buffer.alloc(8);
  w.writeBigUInt64BE(BigInt(window));
  const mac = createHmac("sha256", secret).update("xmas-drop-rotating:").update(w).digest();
  return base32(mac.readBigUInt64BE(0) >> 14n, 10);
}

/** What the event screen shows now. */
export function currentRotatingCode(secret: Buffer, nowSecs: number): {code: string; secondsLeft: number} {
  return {code: rotatingCodeFor(secret, windowOf(nowSecs)), secondsLeft: WINDOW_SECS - (Math.floor(nowSecs) % WINDOW_SECS)};
}

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** True for the current window's code or the previous one's. */
export function checkRotatingCode(secret: Buffer, code: string, nowSecs: number): boolean {
  const c = normaliseCode(code);
  if (!/^[0-9A-Z]{10}$/.test(c)) return false;
  const w = windowOf(nowSecs);
  // Both are compared every time, so the timing does not say which window matched.
  const now = same(c, rotatingCodeFor(secret, w));
  const prev = same(c, rotatingCodeFor(secret, w - 1));
  return now || prev;
}

export const newRotatingSecret = () => randomBytes(32);

/** A fresh single-use code: 128 random bits as 26 base32 characters. */
export function newSingleUseCode(): string {
  const b = randomBytes(16);
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  return base32(n, 26);
}

export function isSingleUseShape(code: string): boolean {
  return /^[0-9A-Z]{26}$/.test(normaliseCode(code));
}

/** What the database keeps of a single-use code. */
export function hashCode(code: string): string {
  return createHash("sha256").update("xmas-drop-code:").update(normaliseCode(code)).digest("hex");
}

export function qrPayload(site: string, dropId: string, code: string): string {
  return `${site.replace(/\/+$/, "")}/d/${dropId}#${code}`;
}
