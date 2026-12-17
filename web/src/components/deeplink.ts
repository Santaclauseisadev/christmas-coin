"use client";

/**
 * Phantom and Solflare deeplinks, for phone browsers with no wallet in the page: the wallet app opens
 * to approve and sends the person back here, where the browser can still read their location.
 *
 * The protocol: this page makes a one-off X25519 key; the wallet answers encrypted to it (NaCl box),
 * first with its address and a session, then with each signature. The key and session stay in this
 * browser's localStorage (the wallet may come back in a new tab) and only let the page ask the wallet
 * to sign again, with the person approving each time.
 */
import nacl from "tweetnacl";
import {base58Decode, base58Encode} from "@/lib/base58";
import {CLUSTER} from "@/lib/public-config";

export type LinkApp = "phantom" | "solflare";
const BASE: Record<LinkApp, string> = {phantom: "https://phantom.app/ul/v1", solflare: "https://solflare.com/ul/v1"};
const KEY = "xmas:wallet-link";
export const LINK_PARAM = "wl";

interface Stored {
  app: LinkApp;
  secret: string;
  walletKey?: string;
  session?: string;
  address?: string;
  carry?: Record<string, string>;
}

function load(): Stored | null {
  try {
    const raw = localStorage.getItem(KEY);
    return raw === null ? null : (JSON.parse(raw) as Stored);
  } catch {
    return null;
  }
}

function save(s: Stored | null) {
  try {
    if (s === null) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    // Storage blocked: the answer can't be read and the page says so.
  }
}

export function linkedWallet(): {app: LinkApp; address: string} | null {
  const s = load();
  return s?.address !== undefined && s.session !== undefined ? {app: s.app, address: s.address} : null;
}

export const forgetLinkedWallet = () => save(null);

function back(path: string, step: "connect" | "sign" | "txs") {
  const u = new URL(path, window.location.origin);
  u.searchParams.set(LINK_PARAM, step);
  return u.toString();
}

/** Opens the wallet app to connect; it returns to `path`. `carry` comes back with the answer. */
export function startConnect(app: LinkApp, path: string, carry?: Record<string, string>) {
  const kp = nacl.box.keyPair();
  save({app, secret: base58Encode(kp.secretKey), ...(carry ? {carry} : {})});
  const q = new URLSearchParams({
    app_url: window.location.origin,
    dapp_encryption_public_key: base58Encode(kp.publicKey),
    redirect_link: back(path, "connect"),
    cluster: CLUSTER,
  });
  window.location.href = `${BASE[app]}/connect?${q}`;
}

function sealed(s: Stored, body: unknown) {
  const shared = nacl.box.before(base58Decode(s.walletKey!)!, base58Decode(s.secret)!);
  const nonce = nacl.randomBytes(24);
  return {
    dapp_encryption_public_key: base58Encode(nacl.box.keyPair.fromSecretKey(base58Decode(s.secret)!).publicKey),
    nonce: base58Encode(nonce),
    payload: base58Encode(nacl.box.after(new TextEncoder().encode(JSON.stringify(body)), nonce, shared)),
  };
}

/** Opens the wallet app to sign `message` as text; it returns to `path`. */
export function startSignMessage(message: string, path: string, carry?: Record<string, string>) {
  const s = load();
  if (s?.walletKey === undefined || s.session === undefined) throw new Error("Connect your wallet first.");
  save({...s, carry: {...(s.carry ?? {}), ...(carry ?? {}), message}});
  const q = new URLSearchParams({...sealed(s, {message: base58Encode(new TextEncoder().encode(message)), session: s.session, display: "utf8"}), redirect_link: back(path, "sign")});
  window.location.href = `${BASE[s.app]}/signMessage?${q}`;
}

/** Opens the wallet app to sign transactions (one approval); the page then sends them. */
export function startSignTransactions(base64s: readonly string[], path: string, carry?: Record<string, string>) {
  const s = load();
  if (s?.walletKey === undefined || s.session === undefined) throw new Error("Connect your wallet first.");
  save({...s, carry: {...(s.carry ?? {}), ...(carry ?? {})}});
  const txs = base64s.map((b) => base58Encode(Uint8Array.from(atob(b), (c) => c.charCodeAt(0))));
  const q = new URLSearchParams({...sealed(s, {transactions: txs, session: s.session}), redirect_link: back(path, "txs")});
  window.location.href = `${BASE[s.app]}/signAllTransactions?${q}`;
}

export type LinkReturn =
  | {kind: "connected"; address: string; carry: Record<string, string>}
  | {kind: "signed"; address: string; message: string; signature: `0x${string}`; carry: Record<string, string>}
  | {kind: "signedTxs"; address: string; transactions: string[]; carry: Record<string, string>}
  | {kind: "error"; message: string; carry: Record<string, string>};

let taken: LinkReturn | null | undefined;

/** The wallet's answer on this page load (read once, then kept), or null. */
export function takeLinkReturn(): LinkReturn | null {
  if (taken === undefined) taken = readLinkReturn();
  return taken;
}

function readLinkReturn(): LinkReturn | null {
  const url = new URL(window.location.href);
  const step = url.searchParams.get(LINK_PARAM);
  if (step !== "connect" && step !== "sign" && step !== "txs") return null;
  const p = Object.fromEntries(url.searchParams);
  for (const k of [LINK_PARAM, "data", "nonce", "phantom_encryption_public_key", "solflare_encryption_public_key", "errorCode", "errorMessage"]) url.searchParams.delete(k);
  history.replaceState(null, "", url.pathname + url.search + url.hash);
  const s = load();
  const carry = s?.carry ?? {};
  if (s === null) return {kind: "error", message: "Your wallet sent you back to a different browser from the one you started in. Carry on in that browser, or start again here.", carry};
  if (p.errorCode !== undefined) return {kind: "error", message: p.errorCode === "4001" ? "You cancelled in your wallet. Try again when you're ready." : (p.errorMessage ?? "Your wallet refused."), carry};
  try {
    const walletKey = step === "connect" ? (p[`${s.app}_encryption_public_key`] ?? "") : (s.walletKey ?? "");
    const shared = nacl.box.before(base58Decode(walletKey)!, base58Decode(s.secret)!);
    const opened = nacl.box.open.after(base58Decode(p.data ?? "")!, base58Decode(p.nonce ?? "")!, shared);
    if (opened === null) throw new Error("unreadable");
    const data = JSON.parse(new TextDecoder().decode(opened)) as {public_key?: string; session?: string; signature?: string; transactions?: unknown};
    if (step === "connect") {
      if (typeof data.public_key !== "string" || typeof data.session !== "string" || base58Decode(data.public_key)?.length !== 32) throw new Error("bad connect");
      save({...s, walletKey, session: data.session, address: data.public_key});
      return {kind: "connected", address: data.public_key, carry};
    }
    if (step === "txs") {
      if (!Array.isArray(data.transactions) || s.address === undefined) throw new Error("bad txs");
      const transactions = data.transactions.map((t) => {
        const bytes = typeof t === "string" ? base58Decode(t) : null;
        if (bytes === null) throw new Error("bad tx");
        let bin = "";
        for (const b of bytes) bin += String.fromCharCode(b);
        return btoa(bin);
      });
      save({...s, carry: {}});
      return {kind: "signedTxs", address: s.address, transactions, carry};
    }
    const sig = typeof data.signature === "string" ? base58Decode(data.signature) : null;
    const message = s.carry?.message;
    if (sig === null || sig.length !== 64 || message === undefined || s.address === undefined) throw new Error("bad signature");
    const {message: _m, ...rest} = s.carry ?? {};
    void _m;
    save({...s, carry: rest});
    return {kind: "signed", address: s.address, message, signature: `0x${Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("")}`, carry: rest};
  } catch {
    return {kind: "error", message: "Your wallet's answer couldn't be read. Try again.", carry};
  }
}

/** A phone browser without a wallet injected: offer the deeplinks. */
export function isPhone(): boolean {
  return typeof navigator !== "undefined" && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
}
