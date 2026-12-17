"use client";

/**
 * The browser side of drops: calling `/api/drops`, the wallet sign-ins, this phone's passkey and the
 * three location readings a claim carries. The phone only collects; the server decides.
 */
import {startAuthentication, startRegistration} from "@simplewebauthn/browser";
import type {Wallet} from "@wallet-standard/base";
import {oneTapSignIn, signMessage, type OneTapInput} from "@/components/wallet";

export type DropStatus = "pending" | "active" | "paused" | "abandoned" | "closed";

/** One prize of a place with several. */
export interface PrizeView {
  readonly id: string;
  readonly mint: string;
  readonly tokenProgram: string;
  readonly amountPerClaim: string;
  readonly claimLimit: number;
  readonly claimsLeft: number;
}

export interface PublicDrop {
  readonly id: string;
  /** The creation this place belongs to (every place of "the drop" shares it). */
  readonly group?: string;
  readonly place?: number;
  readonly pubkey: string;
  readonly title: string;
  readonly creator: string;
  readonly mint: string;
  readonly tokenProgram: string;
  readonly type: "location_code" | "location_only";
  readonly codeKind: "rotating" | "single_use" | null;
  readonly lat: number;
  readonly lng: number;
  readonly radiusM: number;
  readonly country: string;
  readonly amountPerClaim: string;
  readonly claimLimit: number;
  readonly claimsLeft: number;
  readonly opensAt: number;
  readonly expiresAt: number;
  readonly status: DropStatus;
  /** A verified X account may collect every place of the drop. */
  readonly allowXMulti?: boolean;
  /** The drop's picture (its map pin), or null. */
  readonly imageUrl?: string | null;
  /** With several prizes at the place: each one (the claimer chooses one). */
  readonly prizes?: readonly PrizeView[];
  readonly distanceM?: number;
}

/** Who may claim (the rules; never an allowlist's wallets). */
export interface DropConditions {
  readonly hold: {readonly mint: string; readonly minimum: string; readonly mode: "snapshot" | "claim"; readonly minUsd?: number} | null;
  readonly xOnly: boolean;
  readonly allowlist: boolean;
}

/** Metaplex Core: an NFT drop's token program. */
export const MPL_CORE_ID = "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d";
export const isNftDrop = (d: {tokenProgram: string}) => d.tokenProgram === MPL_CORE_ID;

export interface TokenInfo {
  readonly mint: string;
  readonly decimals: number;
  readonly name: string | null;
  readonly symbol: string | null;
  readonly transferFeeBps: number;
  readonly uiMultiplier: number;
  readonly permanentDelegate: boolean;
  readonly imageUrl?: string | null;
}

export interface DropStats {
  readonly paid: number;
  readonly queued: number;
  readonly held: number;
  readonly rejected: number;
  readonly claimers: number;
  readonly xVerified?: number;
}

export const SOL_MINT = "11111111111111111111111111111111";
/** Claims close this long before a drop ends, so every approved claim can still be paid. */
export const CLAIMS_CLOSE_BEFORE_END_SECS = 5 * 60;
/** The server's GPS grace beyond a drop's edge (kept equal to the server's by a test). */
export const CLAIM_GRACE_M = 20;

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retry = false,
  ) {
    super(message);
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {...init, headers: {"content-type": "application/json", ...(init?.headers ?? {})}});
  const b = (await res.json().catch(() => null)) as (T & {error?: string; retry?: boolean}) | null;
  if (!res.ok || b === null) throw new ApiError(b?.error ?? `Something went wrong (${res.status}). Try again.`, res.status, b?.retry === true);
  return b;
}

export const getJson = <T>(path: string) => call<T>(path);
export const postJson = <T>(path: string, body: unknown = {}) => call<T>(path, {method: "POST", body: JSON.stringify(body)});

/* sign-ins */

export async function claimSignInMessage(wallet: string, dropId: string): Promise<string> {
  return (await postJson<{message: string}>("/api/drops/auth/nonce", {wallet, purpose: "claim", dropId})).message;
}

/** "Sign in to claim Christmas Coin drop <id>." with the connected wallet. */
export async function signInToClaim(wallet: string, dropId: string): Promise<{message: string; signature: string}> {
  const message = await claimSignInMessage(wallet, dropId);
  return {message, signature: await signMessage(message)};
}

/** Connect and sign the claim sign-in in one wallet prompt. */
export async function claimOneTap(wallet: Wallet, dropId: string): Promise<{address: string; message: string; signature: string}> {
  const fields = await postJson<OneTapInput>("/api/drops/auth/nonce", {purpose: "claim", dropId, oneTap: true});
  return oneTapSignIn(wallet, fields);
}

export interface Session {
  readonly signedIn: boolean;
  readonly wallet?: string;
  readonly admin?: boolean;
}

export const adminSession = () => getJson<Session>("/api/drops/auth/session").catch(() => ({signedIn: false}) as Session);

export async function manageMessage(wallet: string): Promise<string> {
  return (await postJson<{message: string}>("/api/drops/auth/nonce", {wallet, purpose: "manage"})).message;
}

export const openSession = (message: string, signature: string) => postJson<Session>("/api/drops/auth/session", {message, signature});

/** The admin sign-in with the connected wallet: two prompts, or one when the wallet can. */
export async function adminSignIn(wallet: string): Promise<Session> {
  const message = await manageMessage(wallet);
  return openSession(message, await signMessage(message));
}

export async function adminOneTap(wallet: Wallet): Promise<Session> {
  const fields = await postJson<OneTapInput>("/api/drops/auth/nonce", {purpose: "manage", oneTap: true});
  const signed = await oneTapSignIn(wallet, fields);
  return openSession(signed.message, signed.signature);
}

export async function adminSignOut(): Promise<void> {
  await fetch("/api/drops/auth/session", {method: "DELETE"}).catch(() => undefined);
}

/* this phone's passkey */

const DEVICE_KEY = "xmas:drops-device";

function savedDevice(): string | null {
  try {
    return localStorage.getItem(DEVICE_KEY);
  } catch {
    return null;
  }
}

function saveDevice(id: string | null) {
  try {
    if (id === null) localStorage.removeItem(DEVICE_KEY);
    else localStorage.setItem(DEVICE_KEY, id);
  } catch {
    // Storage blocked: the phone is asked to set up its passkey again next time.
  }
}

export const passkeysSupported = () => typeof window !== "undefined" && typeof window.PublicKeyCredential === "function";
export const hasDevice = () => savedDevice() !== null;
export const forgetDevice = () => saveDevice(null);

/** Creates this phone's passkey (Face ID, fingerprint or PIN); the private key stays on the phone. */
export async function registerDevice(): Promise<string> {
  const optionsJSON = await postJson<Parameters<typeof startRegistration>[0]["optionsJSON"]>("/api/drops/passkey/register-options");
  const response = await startRegistration({optionsJSON});
  const {deviceId} = await postJson<{deviceId: string}>("/api/drops/passkey/register", {response});
  saveDevice(deviceId);
  return deviceId;
}

/** A fresh passkey assertion for one claim. */
export async function confirmDevice(): Promise<unknown> {
  const deviceId = savedDevice();
  const optionsJSON = await postJson<Parameters<typeof startAuthentication>[0]["optionsJSON"]>("/api/drops/passkey/challenge", deviceId === null ? {} : {deviceId});
  try {
    return await startAuthentication({optionsJSON});
  } catch (e) {
    if (deviceId !== null && e instanceof Error && e.name === "NotAllowedError") saveDevice(null);
    throw e;
  }
}

/* location */

export interface Reading {
  readonly lat: number;
  readonly lng: number;
  readonly accuracy: number;
  readonly at: number;
}

const READINGS = 3;
const GAP_MS = 3_000;
const GIVE_UP_MS = 45_000;

export function locationErrorText(e: unknown): string {
  const code = (e as GeolocationPositionError | null)?.code;
  if (code === 1) return "Location is blocked for this site. Allow precise location in your browser's settings, then try again. (Inside a wallet app's browser, open this page in Safari or Chrome instead.)";
  if (code === 2) return "Your phone couldn't find its location. Step into the open and try again.";
  if (code === 3) return "Finding your location took too long. Step into the open and try again.";
  return e instanceof Error ? e.message : "Your location couldn't be read.";
}

/**
 * Three precise readings a few seconds apart from the phone's GPS (nothing cached). Safari only
 * reports a watched position when it moves, so a fresh one-off reading is also asked every few seconds.
 */
export function takeReadings(onReading: (r: Reading, n: number) => void): Promise<Reading[]> {
  return new Promise((resolve, reject) => {
    if (typeof navigator === "undefined" || !("geolocation" in navigator)) {
      reject(new Error("This browser can't read your location."));
      return;
    }
    const geo = navigator.geolocation;
    const opts: PositionOptions = {enableHighAccuracy: true, maximumAge: 0, timeout: 15_000};
    const out: Reading[] = [];
    let last = 0;
    let done = false;
    const finish = (err?: unknown) => {
      if (done) return;
      done = true;
      geo.clearWatch(watch);
      clearInterval(poll);
      clearTimeout(timer);
      if (err === undefined) resolve(out);
      else reject(err);
    };
    const take = (p: GeolocationPosition) => {
      if (done || (out.length > 0 && p.timestamp - last < GAP_MS)) return;
      last = p.timestamp;
      const r = {lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy, at: p.timestamp};
      out.push(r);
      onReading(r, out.length);
      if (out.length >= READINGS) finish();
    };
    const failed = (e: GeolocationPositionError) => {
      if (e.code === 1) finish(e);
    };
    const watch = geo.watchPosition(take, failed, opts);
    const poll = setInterval(() => geo.getCurrentPosition(take, failed, opts), GAP_MS);
    const timer = setTimeout(() => finish(Object.assign(new Error("Finding your location took too long."), {code: out.length > 0 ? 3 : 2})), GIVE_UP_MS);
  });
}

/** Follows the phone's position locally, for "how far to the drop" (nothing is sent). */
export function followMe(onFix: (p: {lat: number; lng: number; accuracy: number}) => void, onError: (e: unknown) => void): () => void {
  if (typeof navigator === "undefined" || !("geolocation" in navigator)) {
    onError(new Error("This browser can't read your location."));
    return () => undefined;
  }
  const id = navigator.geolocation.watchPosition(
    (p) => onFix({lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy}),
    (e) => {
      if (e.code === 1) onError(e);
    },
    {enableHighAccuracy: true, maximumAge: 5_000, timeout: 30_000},
  );
  return () => navigator.geolocation.clearWatch(id);
}

/** One reading, for "near me" on the map or the admin's "pin where I stand". */
export function whereAmI(): Promise<{lat: number; lng: number}> {
  return new Promise((resolve, reject) => {
    if (typeof navigator === "undefined" || !("geolocation" in navigator)) {
      reject(new Error("This browser can't read your location."));
      return;
    }
    navigator.geolocation.getCurrentPosition((p) => resolve({lat: p.coords.latitude, lng: p.coords.longitude}), reject, {enableHighAccuracy: true, maximumAge: 30_000, timeout: 15_000});
  });
}

/* display */

export function distanceM(a: {lat: number; lng: number}, b: {lat: number; lng: number}): number {
  const R = 6_371_000;
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function distanceText(m: number): string {
  return m < 1_000 ? `${Math.round(m)} m` : m < 10_000 ? `${(m / 1_000).toFixed(1)} km` : `${Math.round(m / 1_000).toLocaleString("en-US")} km`;
}

export function timeLeftText(secs: number): string {
  if (secs <= 0) return "ended";
  const d = Math.floor(secs / 86_400);
  const h = Math.floor((secs % 86_400) / 3_600);
  const m = Math.floor((secs % 3_600) / 60);
  if (d >= 2) return `${d} days`;
  if (d === 1) return `1 day ${h} h`;
  if (h > 0) return `${h} h ${m} min`;
  return `${Math.max(1, m)} min`;
}

export function localTime(secs: number): string {
  return new Date(secs * 1000).toLocaleString("en-GB", {weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit"});
}

/** A raw amount in whole tokens (decimals applied), up to 4 decimal places. */
export function tokenAmount(raw: string, decimals: number): string {
  const v = BigInt(raw);
  const unit = 10n ** BigInt(decimals);
  const whole = v / unit;
  const frac = (v % unit).toString().padStart(decimals, "0").slice(0, 4).replace(/0+$/, "");
  return `${whole.toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
}

/**
 * What a wallet shows for a raw amount: decimals applied, then the Scaled UI Amount multiplier when
 * the token has one (tokenized stocks), to at most 6 significant decimals.
 */
export function displayAmount(raw: string, token: Pick<TokenInfo, "decimals" | "uiMultiplier">): string {
  if (token.uiMultiplier === 1) return tokenAmount(raw, token.decimals);
  const v = (Number(BigInt(raw)) / 10 ** token.decimals) * token.uiMultiplier;
  return v.toLocaleString("en-US", {maximumFractionDigits: 6});
}

/**
 * The raw amount for a displayed figure (the admin types what wallets show): undoes the multiplier,
 * then the decimals; rounds down to a whole raw unit. Null if not a positive number.
 */
export function rawFromDisplay(text: string, token: Pick<TokenInfo, "decimals" | "uiMultiplier">): string | null {
  const t = text.trim().replace(/,/g, "");
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  let raw: bigint;
  if (token.uiMultiplier === 1) {
    const [w, f = ""] = t.split(".");
    if (f.length > token.decimals) return null;
    raw = BigInt(w!) * 10n ** BigInt(token.decimals) + BigInt(f.padEnd(token.decimals, "0") || "0");
  } else {
    const n = Math.floor((Number(t) / token.uiMultiplier) * 10 ** token.decimals);
    if (!Number.isFinite(n)) return null;
    raw = BigInt(n);
  }
  return raw > 0n ? raw.toString() : null;
}

export function perClaimText(d: Pick<PublicDrop, "amountPerClaim">, token: TokenInfo | null | undefined): string {
  if (!token) return "Tokens";
  const n = displayAmount(d.amountPerClaim, token);
  return `${n} ${token.symbol ?? (n === "1" ? "token" : "tokens")}`;
}

/**
 * What one claim pays, for lists and the claim page: "0.01 SOL", "1 NFT", or with several prizes
 * "0.01 SOL or 100 XMAS" (each claim gets one of them).
 */
export function prizeText(d: Pick<PublicDrop, "amountPerClaim" | "mint" | "tokenProgram" | "prizes">, tokens: Readonly<Record<string, TokenInfo | undefined>>): string {
  const one = (p: {amountPerClaim: string; mint: string; tokenProgram: string}) => (isNftDrop(p) ? "an NFT" : perClaimText(p, tokens[p.mint]));
  return d.prizes !== undefined && d.prizes.length > 1 ? d.prizes.map(one).join(" or ") : one(d);
}

export const shortAddress = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

export type Phase = "upcoming" | "open" | "closing" | "ended" | "paused" | "full";

export function dropPhase(d: Pick<PublicDrop, "status" | "opensAt" | "expiresAt" | "claimsLeft">, now: number): Phase {
  if (d.status === "paused") return "paused";
  if (d.status === "closed" || d.status === "abandoned" || now >= d.expiresAt) return "ended";
  if (d.claimsLeft <= 0) return "full";
  if (now < d.opensAt) return "upcoming";
  if (now >= d.expiresAt - CLAIMS_CLOSE_BEFORE_END_SECS) return "closing";
  return "open";
}

export const PHASE_TEXT: Record<Phase, string> = {upcoming: "Opens soon", open: "Open", closing: "Closing", ended: "Ended", paused: "Paused", full: "All claimed"};

/* push */

function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const bin = atob((s + pad).replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const pushSupported = () => typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

/** Asks permission and subscribes this browser for the claim's payout ping. */
export async function subscribePush(claimId: string, publicKey: string): Promise<void> {
  const perm = await Notification.requestPermission();
  if (perm !== "granted") throw new Error("Notifications are blocked for this site.");
  const reg = await navigator.serviceWorker.register("/sw.js");
  await navigator.serviceWorker.ready;
  const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({userVisibleOnly: true, applicationServerKey: b64urlToBytes(publicKey)}));
  await postJson("/api/drops/push", {claimId, subscription: sub.toJSON()});
}

/** What X buttons say while X verification isn't set up on this deployment (no X_CLIENT_ID). */
export const X_OFF_REASON = "X verification isn't set up yet";

/** Whether X verification is set up here, and this browser's X sign-in. */
export interface XMe {
  readonly available: boolean;
  readonly signedIn: boolean;
  readonly login?: string;
}
