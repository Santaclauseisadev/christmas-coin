"use client";

import {useEffect} from "react";
import {inputClass} from "@/components/ui";
import {displayAmount, getJson, rawFromDisplay, SOL_MINT, type TokenInfo} from "./client";

/**
 * A drop's other prizes: up to two more besides the first, each a token, SOL or an NFT, with its own
 * amount and number of claims at each place. Every claimer chooses ONE prize among those with
 * claims left.
 */

export interface Extra {
  kind: "token" | "sol" | "nft";
  mint: string;
  amount: string;
  /** Claims of this prize at each place. */
  claims: string;
  /** Filled once the mint is read. */
  token?: TokenInfo | null;
  /** The wallet's balance of it (raw), read with the token. */
  balance?: string | null;
  problem?: string | null;
}

export const MAX_EXTRA = 2;
const SOL: TokenInfo = {mint: SOL_MINT, decimals: 9, name: "Solana", symbol: "SOL", transferFeeBps: 0, uiMultiplier: 1, permanentDelegate: false};

/** The raw amount per claim of an extra prize, or null while it isn't valid yet. */
export function extraRaw(e: Extra): string | null {
  if (e.kind === "nft") return "1";
  if (e.kind === "sol") {
    const r = rawFromDisplay(e.amount, SOL);
    return r !== null && BigInt(r) >= 1_000_000n ? r : null;
  }
  return e.token ? rawFromDisplay(e.amount, e.token) : null;
}

export const extraClaims = (e: Extra) => Number(e.claims) || 0;
export const extraReady = (e: Extra) => extraRaw(e) !== null && Number.isInteger(extraClaims(e)) && extraClaims(e) >= 1 && extraClaims(e) <= 100_000;
export const extraMint = (e: Extra) => (e.kind === "sol" ? SOL_MINT : e.kind === "nft" ? "" : e.mint.trim());
export const extraToken = (e: Extra): TokenInfo | null => (e.kind === "sol" ? SOL : e.kind === "token" ? (e.token ?? null) : null);

export function ExtraPrizes({
  extras,
  setExtras,
  wallet,
  holdings,
  nftAllowed,
  nftLabel,
  solHeld,
}: {
  extras: Extra[];
  setExtras: (f: (xs: Extra[]) => Extra[]) => void;
  wallet: string;
  holdings: readonly {mint: string; token: TokenInfo | null}[];
  /** No other prize is an NFT, and the drop has a picture. */
  nftAllowed: boolean;
  nftLabel: string;
  solHeld: string | null;
}) {
  const update = (i: number, over: Partial<Extra>) => setExtras((xs) => xs.map((x, j) => (j === i ? {...x, ...over} : x)));
  return (
    <div className="space-y-2">
      {extras.map((e, i) => (
        <Row
          key={i}
          n={i + 2}
          e={e}
          wallet={wallet}
          holdings={holdings}
          solHeld={solHeld}
          nftAllowed={nftAllowed || e.kind === "nft"}
          nftLabel={nftLabel}
          update={(o) => update(i, o)}
          remove={() => setExtras((xs) => xs.filter((_, j) => j !== i))}
        />
      ))}
      {extras.length < MAX_EXTRA ? (
        <button type="button" className="text-sm text-gold underline underline-offset-4" onClick={() => setExtras((xs) => [...xs, {kind: "sol", mint: "", amount: "", claims: "50"}])}>
          + Add another prize
        </button>
      ) : null}
    </div>
  );
}

function Row({
  n,
  e,
  wallet,
  holdings,
  solHeld,
  nftAllowed,
  nftLabel,
  update,
  remove,
}: {
  n: number;
  e: Extra;
  wallet: string;
  holdings: readonly {mint: string; token: TokenInfo | null}[];
  solHeld: string | null;
  nftAllowed: boolean;
  nftLabel: string;
  update: (o: Partial<Extra>) => void;
  remove: () => void;
}) {
  // Read the token once its address looks right.
  useEffect(() => {
    if (e.kind !== "token") return;
    const mint = e.mint.trim();
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) return;
    let live = true;
    getJson<{token: TokenInfo; balance: string | null}>(`/api/drops/token?mint=${encodeURIComponent(mint)}&owner=${wallet}`).then(
      (r) => live && update({token: r.token, balance: r.balance, problem: null}),
      (err: Error) => live && update({token: null, balance: null, problem: err.message}),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [e.kind, e.mint, wallet]);

  const kinds: {value: Extra["kind"]; label: string}[] = [
    {value: "sol", label: "SOL"},
    {value: "token", label: "A token"},
    ...(nftAllowed ? [{value: "nft" as const, label: "An NFT"}] : []),
  ];
  const raw = extraRaw(e);
  const token = extraToken(e);
  const available = e.kind === "sol" ? solHeld : e.kind === "token" ? (e.balance ?? null) : null;
  return (
    <div className="space-y-2 rounded-xl bg-white/5 p-3 text-sm ring-1 ring-white/15">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold">Prize {n}</span>
        <button type="button" className="text-xs text-frost/70 underline underline-offset-4" onClick={remove}>
          Remove
        </button>
      </div>
      <div className="flex flex-wrap gap-1.5" role="group" aria-label={`Prize ${n} is`}>
        {kinds.map((k) => (
          <button
            key={k.value}
            type="button"
            aria-pressed={e.kind === k.value}
            onClick={() => update({kind: k.value, token: null, problem: null})}
            className={`rounded-full px-3 py-1 text-xs ring-1 ${e.kind === k.value ? "bg-gold text-pine-deep ring-gold" : "ring-white/20 text-frost/80"}`}
          >
            {k.label}
          </button>
        ))}
      </div>
      {e.kind === "token" ? (
        <>
          {holdings.length > 0 ? (
            <select aria-label={`Prize ${n} token`} value={holdings.some((h) => h.mint === e.mint) ? e.mint : ""} onChange={(ev) => update({mint: ev.target.value, token: null, problem: null})} className={inputClass}>
              <option value="">Choose from the wallet…</option>
              {holdings.map((h) => (
                <option key={h.mint} value={h.mint}>
                  {h.token?.symbol ?? h.token?.name ?? `${h.mint.slice(0, 4)}…${h.mint.slice(-4)}`}
                </option>
              ))}
            </select>
          ) : null}
          <input
            value={e.mint}
            onChange={(ev) => update({mint: ev.target.value.trim(), token: null, problem: null})}
            placeholder="Or paste a token mint"
            className={`${inputClass} font-mono`}
            autoComplete="off"
            spellCheck={false}
            aria-label={`Prize ${n} token mint`}
          />
          {e.problem ? <p className="text-xs text-gold-soft">{e.problem}</p> : null}
        </>
      ) : null}
      {e.kind === "nft" ? <p className="text-xs text-frost/70">Each claim that wins it mints &ldquo;{nftLabel || "NFT"} #n&rdquo; with the drop&apos;s picture.</p> : null}
      <div className="grid grid-cols-2 gap-2">
        {e.kind !== "nft" ? (
          <label className="space-y-1">
            <span className="block text-xs text-frost/70">{token?.symbol ?? "Tokens"} per claim</span>
            <input value={e.amount} onChange={(ev) => update({amount: ev.target.value.replace(/,/g, ".").replace(/[^\d.]/g, "")})} inputMode="decimal" placeholder={e.kind === "sol" ? "0.01" : ""} className={inputClass} />
            {available !== null && token !== null ? (
              <span className="block text-xs text-frost/60">
                Held: {displayAmount(available, token)} {token.symbol}
              </span>
            ) : null}
          </label>
        ) : null}
        <label className="space-y-1">
          <span className="block text-xs text-frost/70">Claims at each place</span>
          <input value={e.claims} onChange={(ev) => update({claims: ev.target.value.replace(/\D/g, "").slice(0, 6)})} inputMode="numeric" className={inputClass} />
        </label>
      </div>
      {e.kind === "sol" && e.amount !== "" && raw === null ? <p className="text-xs text-gold-soft">At least 0.001 SOL a claim.</p> : null}
    </div>
  );
}
