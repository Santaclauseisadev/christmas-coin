/**
 * The admin desk password. The team can open the desk (overview, drops list, claim reviews, sleigh
 * settings) with a password alone, no wallet. Anything that moves funds (creating, ending or closing
 * a drop, funding sleigh pots) still needs an admin wallet to sign, so the password never reaches the
 * treasury.
 *
 * - The password is kept only as a scrypt hash in `admin_settings`, never in plain text.
 * - It must be at least 12 characters. The first one is set by a signed-in admin wallet; after that,
 *   an admin wallet or someone who knows the current password can change it.
 * - Changing it signs out every open desk session (each session carries the hash's fingerprint).
 * - Wrong guesses are limited per network address and in total, in the database, so the limit holds
 *   across server instances: 8 per address and 40 overall in 15 minutes.
 */
import {createHash, randomBytes, scrypt as scryptCb, timingSafeEqual} from "node:crypto";
import {promisify} from "node:util";
import {seal, unseal} from "./crypto";
import type {DropsStore} from "./store";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: {N: number; r: number; p: number; maxmem: number}) => Promise<Buffer>;

export const DESK_COOKIE = "xmas_desk";
export const DESK_SESSION_SECS = 12 * 3600;
export const MIN_PASSWORD = 12;
const KEY = "desk_password";
const N = 2 ** 15;
const WINDOW_SECS = 15 * 60;
const MAX_PER_ADDRESS = 8;
const MAX_TOTAL = 40;

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const h = await scrypt(pw, salt, 32, {N, r: 8, p: 1, maxmem: 64 * 1024 * 1024});
  return `scrypt$${N}$${salt.toString("base64url")}$${h.toString("base64url")}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [kind, n, salt, hash] = stored.split("$");
  if (kind !== "scrypt" || !n || !salt || !hash) return false;
  const want = Buffer.from(hash, "base64url");
  const got = await scrypt(pw, Buffer.from(salt, "base64url"), want.length, {N: Number(n), r: 8, p: 1, maxmem: 64 * 1024 * 1024});
  return got.length === want.length && timingSafeEqual(got, want);
}

/** A short fingerprint of the stored hash: sessions made under an older password stop working. */
const fingerprint = (stored: string) => createHash("sha256").update(stored).digest("base64url").slice(0, 16);

export function passwordProblem(pw: unknown): string | null {
  if (typeof pw !== "string" || pw.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters.`;
  if (pw.length > 200) return "That password is too long.";
  if (/^(.)\1+$/.test(pw)) return "Pick something harder to guess.";
  return null;
}

export const storedPassword = (store: DropsStore) => store.getSetting(KEY);

export async function setPassword(store: DropsStore, pw: string, now: number, by: string): Promise<void> {
  await store.setSetting(KEY, await hashPassword(pw), now, by);
}

interface DeskSession {
  readonly exp: number;
  readonly fp: string;
}

export function sealDesk(root: Buffer, stored: string, now: number): string {
  return seal(root, "xmas-desk-session", Buffer.from(JSON.stringify({exp: now + DESK_SESSION_SECS, fp: fingerprint(stored)} satisfies DeskSession), "utf8"));
}

/** Whether the desk cookie is a live session under the current password. */
export function openDesk(root: Buffer, value: string | undefined, stored: string | null, now: number): boolean {
  if (!value || stored === null) return false;
  const raw = unseal(root, "xmas-desk-session", value);
  if (raw === null) return false;
  try {
    const s = JSON.parse(raw.toString("utf8")) as DeskSession;
    return typeof s.exp === "number" && s.exp > now && s.fp === fingerprint(stored);
  } catch {
    return false;
  }
}

export type LoginResult = {ok: true; cookie: string} | {ok: false; status: number; error: string};

/** Checks a password guess, counting wrong ones; on success, the desk cookie's value. */
export async function login(store: DropsStore, root: Buffer, pw: unknown, address: string, now: number): Promise<LoginResult> {
  const stored = await storedPassword(store);
  if (stored === null) return {ok: false, status: 409, error: "No desk password is set yet. Sign in with an admin wallet and set one."};
  const since = now - WINDOW_SECS;
  const [mine, all] = await Promise.all([store.deskFailures(since, address), store.deskFailures(since, null)]);
  if (mine >= MAX_PER_ADDRESS || all >= MAX_TOTAL) return {ok: false, status: 429, error: "Too many wrong passwords. Wait 15 minutes and try again."};
  const good = typeof pw === "string" && pw.length <= 200 && (await verifyPassword(pw, stored));
  await store.logDeskLogin(address, good, now);
  if (!good) return {ok: false, status: 401, error: "That password isn't right."};
  return {ok: true, cookie: sealDesk(root, stored, now)};
}
