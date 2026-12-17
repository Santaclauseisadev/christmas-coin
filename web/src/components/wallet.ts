"use client";

/**
 * Solana wallets in the browser through the Wallet Standard: Phantom, Solflare, Backpack and any
 * wallet that registers itself are found without per-wallet code. The site asks a wallet to connect,
 * sign a sign-in message, or sign a transaction the server built; it never sees a key.
 */
import {getWallets} from "@wallet-standard/app";
import type {Wallet, WalletAccount} from "@wallet-standard/base";
import {useSyncExternalStore} from "react";
import {base58Encode} from "@/lib/base58";
import {WALLET_CHAIN} from "@/lib/public-config";

const CONNECT = "standard:connect";
const DISCONNECT = "standard:disconnect";
const EVENTS = "standard:events";
const SIGN_AND_SEND = "solana:signAndSendTransaction";
const SIGN = "solana:signTransaction";
const SIGN_MESSAGE = "solana:signMessage";
const SIGN_IN = "solana:signIn";
const CHOSEN = "xmas:wallet";

export interface WalletState {
  readonly wallets: readonly Wallet[];
  readonly wallet: Wallet | null;
  readonly account: WalletAccount | null;
  readonly connecting: boolean;
  readonly error: string | null;
}

const EMPTY: WalletState = {wallets: [], wallet: null, account: null, connecting: false, error: null};
let state: WalletState = EMPTY;
const listeners = new Set<() => void>();
let started = false;
let restoring = true;
let unfollow: (() => void) | null = null;

const usable = (w: Wallet) => CONNECT in w.features && (SIGN in w.features || SIGN_AND_SEND in w.features) && w.chains.some((c) => c.startsWith("solana:"));
const solanaAccount = (accounts: readonly WalletAccount[]) => accounts.find((a) => a.chains.some((c) => c.startsWith("solana:"))) ?? accounts[0] ?? null;
const hex = (b: Uint8Array) => `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}` as const;

function set(next: Partial<WalletState>) {
  state = {...state, ...next};
  for (const l of listeners) l();
}

function remember(name: string | null) {
  try {
    if (name === null) localStorage.removeItem(CHOSEN);
    else localStorage.setItem(CHOSEN, name);
  } catch {
    // Storage blocked: the connection lasts as long as the page.
  }
}

function start() {
  if (started || typeof window === "undefined") return;
  started = true;
  const api = getWallets();
  const refresh = () => {
    set({wallets: api.get().filter(usable)});
    if (!restoring) return;
    let name: string | null = null;
    try {
      name = localStorage.getItem(CHOSEN);
    } catch {
      name = null;
    }
    if (name === null) {
      restoring = false;
      return;
    }
    const w = state.wallets.find((x) => x.name === name);
    if (w === undefined) return; // not registered yet
    restoring = false;
    void connectWallet(w, {silent: true});
  };
  refresh();
  api.on("register", refresh);
  api.on("unregister", refresh);
}

export function useWallet(): WalletState {
  return useSyncExternalStore(
    (l) => {
      start();
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
    () => EMPTY,
  );
}

export const walletNow = () => state;

type EventsFeature = {on: (e: "change", l: (c: {accounts?: readonly WalletAccount[]}) => void) => () => void};

function follow(wallet: Wallet) {
  unfollow?.();
  unfollow = null;
  if (!(EVENTS in wallet.features)) return;
  unfollow = (wallet.features[EVENTS] as EventsFeature).on("change", ({accounts}) => {
    if (accounts === undefined || state.wallet !== wallet) return;
    const account = solanaAccount(accounts);
    if (account === null) {
      remember(null);
      set({wallet: null, account: null});
    } else set({account});
  });
}

type ConnectFeature = {connect: (i?: {silent?: boolean}) => Promise<{accounts: readonly WalletAccount[]}>};

export async function connectWallet(wallet: Wallet, {silent = false}: {silent?: boolean} = {}): Promise<void> {
  if (!silent) restoring = false;
  set({connecting: !silent, error: null});
  try {
    const {accounts} = await (wallet.features[CONNECT] as ConnectFeature).connect(silent ? {silent: true} : undefined);
    const account = solanaAccount(accounts);
    if (account === null) throw new Error("The wallet connected without sharing an account.");
    remember(wallet.name);
    set({wallet, account, connecting: false});
    follow(wallet);
  } catch (e) {
    if (silent) {
      remember(null);
      set({connecting: false});
    } else set({connecting: false, error: e instanceof Error ? e.message : String(e)});
  }
}

export async function disconnectWallet(): Promise<void> {
  const w = state.wallet;
  restoring = false;
  remember(null);
  unfollow?.();
  unfollow = null;
  set({wallet: null, account: null, error: null});
  if (w && DISCONNECT in w.features) await (w.features[DISCONNECT] as {disconnect: () => Promise<void>}).disconnect().catch(() => undefined);
}

type SignMessageFeature = {signMessage: (...i: {account: WalletAccount; message: Uint8Array}[]) => Promise<readonly {signedMessage: Uint8Array; signature: Uint8Array}[]>};

/** The wallet signs a text message exactly as given; answers the signature as 0x hex. */
export async function signMessage(text: string): Promise<`0x${string}`> {
  const {wallet, account} = state;
  if (wallet === null || account === null) throw new Error("Connect a wallet first.");
  if (!(SIGN_MESSAGE in wallet.features)) throw new Error(`${wallet.name} can't sign messages.`);
  const message = new TextEncoder().encode(text);
  const [out] = await (wallet.features[SIGN_MESSAGE] as SignMessageFeature).signMessage({account, message});
  if (out === undefined) throw new Error("The wallet returned no signature.");
  const same = out.signedMessage.length === message.length && out.signedMessage.every((b, i) => b === message[i]);
  if (!same) throw new Error(`${wallet.name} changed the message before signing it.`);
  return hex(out.signature);
}

export interface OneTapInput {
  readonly domain: string;
  readonly statement: string;
  readonly uri: string;
  readonly version: "1";
  readonly nonce: string;
  readonly issuedAt: string;
  readonly expirationTime: string;
}

type SignInFeature = {signIn: (...i: OneTapInput[]) => Promise<readonly {account: WalletAccount; signedMessage: Uint8Array; signature: Uint8Array}[]>};

export const canOneTap = (w: Wallet) => SIGN_IN in w.features;

/** Connect and sign in with one prompt (Wallet Standard `solana:signIn`). */
export async function oneTapSignIn(wallet: Wallet, input: OneTapInput): Promise<{message: string; signature: `0x${string}`; address: string}> {
  restoring = false;
  set({connecting: true, error: null});
  try {
    const [out] = await (wallet.features[SIGN_IN] as SignInFeature).signIn(input);
    if (out === undefined) throw new Error("The wallet returned no sign-in.");
    remember(wallet.name);
    set({wallet, account: out.account, connecting: false});
    follow(wallet);
    return {message: new TextDecoder().decode(out.signedMessage), signature: hex(out.signature), address: out.account.address};
  } catch (e) {
    set({connecting: false});
    throw e;
  }
}

type SignFeature = {signTransaction: (...i: {account: WalletAccount; transaction: Uint8Array; chain: string}[]) => Promise<readonly {signedTransaction: Uint8Array}[]>};
type SignAndSendFeature = {signAndSendTransaction: (...i: {account: WalletAccount; transaction: Uint8Array; chain: string}[]) => Promise<readonly {signature: Uint8Array}[]>};

const fromB64 = (b: string) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
const toB64 = (b: Uint8Array) => {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
};

/**
 * The wallet signs a server-built transaction and the site sends it through its own RPC (so a wallet
 * set to another network doesn't fail it). Wallets that can only sign-and-send do that instead.
 */
export async function signAndSend(base64: string): Promise<string> {
  const {wallet, account} = state;
  if (wallet === null || account === null) throw new Error("Connect a wallet first.");
  if (SIGN in wallet.features) {
    const [signed] = await (wallet.features[SIGN] as SignFeature).signTransaction({account, transaction: fromB64(base64), chain: WALLET_CHAIN});
    if (signed === undefined) throw new Error("The wallet returned no signed transaction.");
    return sendSigned(toB64(signed.signedTransaction));
  }
  const [out] = await (wallet.features[SIGN_AND_SEND] as SignAndSendFeature).signAndSendTransaction({account, transaction: fromB64(base64), chain: WALLET_CHAIN});
  if (out === undefined) throw new Error("The wallet returned no signature.");
  return base58Encode(out.signature);
}

export async function sendSigned(base64: string): Promise<string> {
  const r = await fetch("/api/solana/send", {method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify({transaction: base64})});
  const b = (await r.json().catch(() => ({}))) as {signature?: string; error?: string};
  if (!r.ok || b.signature === undefined) throw new Error(b.error ?? `The transaction couldn't be sent (${r.status}).`);
  return b.signature;
}

/** Polls until the transaction confirms or fails; gives up after about a minute. */
export async function waitForTx(sig: string): Promise<"confirmed" | "failed" | "unknown"> {
  for (let i = 0; i < 40; i++) {
    const r = await fetch(`/api/solana/status?sig=${encodeURIComponent(sig)}`).catch(() => null);
    if (r?.ok) {
      const {status} = (await r.json()) as {status: string};
      if (status === "confirmed" || status === "failed") return status;
    }
    await new Promise((res) => setTimeout(res, 1_500));
  }
  return "unknown";
}
