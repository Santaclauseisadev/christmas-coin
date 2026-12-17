"use client";

import {useRouter} from "next/navigation";
import {useEffect, useMemo, useState} from "react";
import {displayAmount, distanceText, getJson, postJson, rawFromDisplay, shortAddress, SOL_MINT, whereAmI, X_OFF_REASON, type PublicDrop, type XMe, type TokenInfo} from "@/components/drops/client";
import {DropsMap, type FlyTarget} from "@/components/drops/drops-map";
import {ExtraPrizes, extraClaims, extraMint, extraRaw, extraReady, type Extra} from "@/components/drops/extra-prizes";
import {Button, Card, Field, inputClass, Notice} from "@/components/ui";
import {signAndSend, useWallet, waitForTx} from "@/components/wallet";
import {TOKEN_MINT} from "@/lib/public-config";
import {AdminGate} from "./admin-gate";

interface Holding {
  mint: string;
  balance: string;
  usable: boolean;
  reason: string | null;
  token: TokenInfo | null;
}

interface Prepared {
  drop: PublicDrop;
  groupId: string;
  drops: {id: string; place: number; asset: number; status: string}[];
  transactions: {transaction: string; dropIds: string[]}[];
  lamportsNeeded: string;
  notes: string[];
}

interface Place {
  pin: {lat: number; lng: number} | null;
  country: string | null;
  countryNote: string | null;
  countryBusy: boolean;
  radius: string;
  limit: string;
}

const SOL: TokenInfo = {mint: SOL_MINT, decimals: 9, name: "Solana", symbol: "SOL", transferFeeBps: 0, uiMultiplier: 1, permanentDelegate: false};
const MAX_PLACES = 100;
const NFT = "nft";
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const newPlace = (limit = "50", radius = "100"): Place => ({pin: null, country: null, countryNote: null, countryBusy: false, radius, limit});

/** `YYYY-MM-DDTHH:MM` in local time, for a datetime-local input. */
function localInput(secs: number): string {
  const d = new Date(secs * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
const fromInput = (v: string) => {
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? Math.floor(t / 1000) : NaN;
};

/** Every Solana address in a pasted list or CSV (any column), once each. */
function walletsIn(text: string): string[] {
  return [...new Set(text.split(/[\s,;"']+/).filter((w) => BASE58.test(w)))];
}

export function NewDrop() {
  return <AdminGate>{(wallet) => <Wizard wallet={wallet} />}</AdminGate>;
}

function Wizard({wallet}: {wallet: string}) {
  const router = useRouter();
  const {account} = useWallet();
  const [xOn, setXOn] = useState(false);
  // Prize 1: SOL, a token, or an NFT.
  const [holdings, setHoldings] = useState<{lamports: string; tokens: Holding[]} | null>(null);
  const [holdingsError, setHoldingsError] = useState<string | null>(null);
  const [mint, setMint] = useState<string>(SOL_MINT);
  const [pasted, setPasted] = useState("");
  const [pastedToken, setPastedToken] = useState<{token: TokenInfo; balance: string} | null>(null);
  const [pasteProblem, setPasteProblem] = useState<string | null>(null);
  const [amount, setAmount] = useState("0.01");
  const [nftName, setNftName] = useState("");
  const [firstClaims, setFirstClaims] = useState("50");
  const [extras, setExtras] = useState<Extra[]>([]);
  // Picture
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [imageBusy, setImageBusy] = useState(false);
  const [imageProblem, setImageProblem] = useState<string | null>(null);
  // Places
  const [title, setTitle] = useState("");
  const [places, setPlaces] = useState<Place[]>([newPlace()]);
  const [current, setCurrent] = useState(0);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<{name: string; lat: number; lng: number; country: string | null}[] | null>(null);
  const [fly, setFly] = useState<FlyTarget | null>(null);
  const [allowXMulti, setAllowXMulti] = useState(false);
  // Who may claim
  const type = "location_only" as const;
  const [crowd, setCrowd] = useState(false);
  // Christmas Coin: every drop is for holders. Its contract address is checked on chain first.
  const [holdMint, setHoldMint] = useState(TOKEN_MINT ?? "");
  const [holdToken, setHoldToken] = useState<TokenInfo | null>(null);
  const [holdChecking, setHoldChecking] = useState(false);
  const [holdProblem, setHoldProblem] = useState<string | null>(null);
  const [floorUsd, setFloorUsd] = useState(20);
  const [floorRaw, setFloorRaw] = useState<string | null>(null);
  const [holdMode, setHoldMode] = useState<"snapshot" | "claim">("claim");
  const [xOnly, setXOnly] = useState(false);
  const [allowOn, setAllowOn] = useState(false);
  const [allowText, setAllowText] = useState("");
  // When
  const [opens, setOpens] = useState(() => localInput(Math.floor(Date.now() / 1000) + 60));
  const [ends, setEnds] = useState(() => localInput(Math.floor(Date.now() / 1000) + 3 * 3_600));
  // Create
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [prepared, setPrepared] = useState<Prepared | null>(null);

  useEffect(() => {
    getJson<XMe>("/api/x/me").then(
      (r) => setXOn(r.available),
      () => setXOn(false),
    );
    getJson<{lamports: string; tokens: Holding[]}>("/api/drops/holdings").then(setHoldings, (e: Error) => setHoldingsError(e.message));
  }, []);

  // The holder condition's token, read once its address looks right.
  useEffect(() => {
    const m = holdMint.trim();
    setHoldToken(null);
    setHoldProblem(null);
    setHoldChecking(false);
    if (m === "") return;
    if (!BASE58.test(m)) {
      setHoldProblem("That isn't a Solana address.");
      return;
    }
    if (m === SOL_MINT) {
      setHoldProblem("That's SOL, not Christmas Coin.");
      return;
    }
    let live = true;
    setHoldChecking(true);
    getJson<{token: TokenInfo}>(`/api/drops/token?mint=${encodeURIComponent(m)}`)
      .then(
        (r) => live && setHoldToken(r.token),
        (e: Error) => live && setHoldProblem(e.message),
      )
      .finally(() => live && setHoldChecking(false));
    return () => {
      live = false;
    };
  }, [holdMint]);
  useEffect(() => {
    const m = holdMint.trim();
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(m)) return;
    let live = true;
    getJson<{usd: number; minimum: string | null}>(`/api/drops/hold-floor?mint=${m}`).then(
      (r) => {
        if (!live) return;
        setFloorUsd(r.usd);
        setFloorRaw(r.minimum);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [holdMint]);

  const isNft = mint === NFT;
  const token: TokenInfo | null = useMemo(() => {
    if (mint === SOL_MINT) return SOL;
    if (mint === NFT) return null;
    if (pastedToken?.token.mint === mint) return pastedToken.token;
    return holdings?.tokens.find((t) => t.mint === mint)?.token ?? null;
  }, [mint, holdings, pastedToken]);
  const balance = mint === SOL_MINT ? (holdings?.lamports ?? null) : pastedToken?.token.mint === mint ? pastedToken.balance : (holdings?.tokens.find((t) => t.mint === mint)?.balance ?? null);
  const raw = isNft ? "1" : token === null ? null : rawFromDisplay(amount, token);
  const several = extras.length > 0;
  const nftUsed = isNft || extras.some((e) => e.kind === "nft");
  const firstN = Number(firstClaims);

  const update = (i: number, over: Partial<Place>) => setPlaces((ps) => ps.map((p, j) => (j === i ? {...p, ...over} : p)));
  /** Claims a place pays in all (with several prizes: theirs added up). */
  const placeLimit = (p: Place) => (several ? firstN + extras.reduce((s, e) => s + extraClaims(e), 0) : Number(p.limit));
  /** Claims of prize 1 across every place. */
  const firstTotal = several ? firstN * places.length : places.reduce((s, p) => s + (Number(p.limit) || 0), 0);
  const total = raw !== null && Number.isFinite(firstTotal) ? BigInt(raw) * BigInt(Math.max(0, Math.floor(firstTotal))) : null;
  const opensAt = fromInput(opens);
  const expiresAt = fromInput(ends);
  const allowlist = useMemo(() => walletsIn(allowText), [allowText]);
  const holdRaw = "1"; // the $20 floor (price.ts) is what counts; it is applied at every claim

  async function checkPasted() {
    setPasteProblem(null);
    try {
      const res = await getJson<{token: TokenInfo; balance: string}>(`/api/drops/token?mint=${encodeURIComponent(pasted.trim())}&owner=${wallet}`);
      setPastedToken(res);
      setMint(res.token.mint);
    } catch (e) {
      setPasteProblem((e as Error).message);
    }
  }

  async function uploadPicture(file: File) {
    setImageProblem(null);
    setImageBusy(true);
    try {
      const r = await fetch("/api/drops/image", {method: "POST", body: file, headers: {"content-type": file.type || "application/octet-stream"}});
      const b = (await r.json().catch(() => ({}))) as {url?: string; error?: string};
      if (!r.ok || b.url === undefined) throw new Error(b.error ?? `The picture couldn't be uploaded (${r.status}).`);
      setImageUrl(b.url);
    } catch (e) {
      setImageProblem((e as Error).message);
    } finally {
      setImageBusy(false);
    }
  }

  async function place(i: number, lat: number, lng: number) {
    update(i, {pin: {lat, lng}, country: null, countryNote: null, countryBusy: true});
    try {
      const c = await getJson<{country: string | null; name: string | null}>(`/api/drops/places?lat=${lat}&lng=${lng}`);
      update(i, {country: c.country, countryNote: c.name, countryBusy: false});
    } catch (e) {
      update(i, {country: null, countryNote: (e as Error).message, countryBusy: false});
    }
  }

  async function search() {
    setResults(null);
    try {
      setResults((await getJson<{places: {name: string; lat: number; lng: number; country: string | null}[]}>(`/api/drops/places?q=${encodeURIComponent(query)}`)).places);
    } catch (e) {
      setProblem((e as Error).message);
    }
  }

  const blocked = ((): string | null => {
    if (holdMint.trim() === "") return "Enter the Christmas Coin contract address (CA) in step 1.";
    if (holdChecking) return "Checking the Christmas Coin contract address on chain…";
    if (holdToken === null) return `The Christmas Coin contract address isn't verified${holdProblem ? `: ${holdProblem}` : "."}`;
    if (nftUsed && (nftName.trim().length < 1 || nftName.trim().length > 24)) return "Give the NFT a name of 1-24 characters.";
    if (isNft) {
      if (imageUrl === null) return "An NFT prize needs the drop's picture (it's the NFT's image).";
    } else {
      if (token === null) return "Pick the prize.";
      if (raw === null) return "Enter the amount per claim.";
      if (mint === SOL_MINT && BigInt(raw) < 1_000_000n) return "A SOL drop pays at least 0.001 SOL a claim.";
    }
    if (several) {
      if (!Number.isInteger(firstN) || firstN < 1 || firstN > 100_000) return "Say how many claims prize 1 has at each place (1-100,000).";
      const bad = extras.findIndex((e) => !extraReady(e));
      if (bad >= 0) return `Finish prize ${bad + 2}: its amount and claims at each place.`;
      const mints = [isNft ? "" : mint, ...extras.map(extraMint)].filter((m) => m !== "");
      if (new Set(mints).size !== mints.length) return "Each prize must be a different token.";
      if (extras.some((e) => e.kind === "nft") && imageUrl === null) return "An NFT prize needs the drop's picture.";
      if (extras.filter((e) => e.kind === "nft").length + (isNft ? 1 : 0) > 1) return "A drop can offer one NFT prize at most.";
    }
    if (!isNft && token !== null && balance !== null && total !== null && BigInt(balance) < total) return `This wallet holds ${displayAmount(balance, token)} ${token.symbol ?? ""}; the drop needs ${displayAmount(total.toString(), token)}.`;
    if (title.trim().length < 1 || title.trim().length > 60) return "Give the drop a name (up to 60 characters).";
    for (const [i, p] of places.entries()) {
      const which = places.length > 1 ? ` (place ${i + 1})` : "";
      if (p.pin === null) return `Put the pin on the map${which}.`;
      if (p.countryBusy) return `Finding the pin's country${which}…`;
      if (p.country === null) return `The pin's country isn't known${which}. Move the pin onto land, or try again.`;
      const r = Number(p.radius);
      if (!Number.isInteger(r) || r < 25 || r > 5_000) return `The radius must be between 25 m and 5,000 m${which}.`;
      const l = placeLimit(p);
      if (!several && (!Number.isInteger(l) || l < 1 || l > 100_000)) return `The claim limit must be between 1 and 100,000${which}.`;
    }

    if (xOnly && !xOn) return `Verified-X-only drops need X sign-in: ${X_OFF_REASON}.`;
    if (allowOn && allowlist.length === 0) return "Paste the allowlist's wallets (or a CSV), or turn the allowlist off.";
    if (!Number.isFinite(opensAt) || !Number.isFinite(expiresAt)) return "Set when the drop opens and ends.";
    if (expiresAt - opensAt < 15 * 60) return "The drop must run for at least 15 minutes.";
    if (expiresAt - opensAt > 31 * 86_400) return "A drop runs for at most 31 days.";
    if (account === null) return "Connect the admin wallet in this browser to sign the deposit.";
    if (account.address !== wallet) return `Switch your wallet to ${shortAddress(wallet)} (the one you signed in with).`;
    return null;
  })();

  const leadId = (p: Prepared) => p.drops.find((d) => d.place === 0 && d.asset === 0)?.id ?? p.drop.id;

  async function send(p: Prepared) {
    // Transactions go one after another: an NFT prize's collection is made by the first.
    for (const [i, t] of p.transactions.entries()) {
      setBusy(p.transactions.length > 1 ? `Approve transaction ${i + 1} of ${p.transactions.length} in your wallet…` : "Approve the deposit in your wallet…");
      const sig = await signAndSend(t.transaction);
      setBusy("Waiting for Solana to confirm…");
      const st = await waitForTx(sig);
      if (st === "failed") throw new Error("A transaction failed on chain. Nothing more was taken. Press Try again.");
    }
    const c = await postJson<{drops: {id: string; status: string}[]}>("/api/drops/confirm", {groupId: p.groupId});
    if (c.drops.every((d) => d.status === "active")) router.push(`/admin/drops/${leadId(p)}`);
    else throw new Error("Part of the drop hasn't shown up on chain yet. Press Try again in a moment.");
  }

  function request() {
    const prize1 = isNft ? {mint: "", amountPerClaim: "1", nft: {name: nftName.trim()}} : {mint, amountPerClaim: raw};
    return {
      title: title.trim(),
      type,
      crowdEvent: crowd,
      opensAt,
      expiresAt,
      imageUrl,
      allowXMulti: places.length > 1 && xOn && allowXMulti,
      locations: places.map((p) => ({lat: p.pin!.lat, lng: p.pin!.lng, country: p.country, radiusM: Number(p.radius), claimLimit: placeLimit(p)})),
      ...(several
        ? {
            assets: [
              {...prize1, claims: firstN},
              ...extras.map((e) => ({mint: extraMint(e), amountPerClaim: extraRaw(e), claims: extraClaims(e), ...(e.kind === "nft" ? {nft: {name: nftName.trim()}} : {})})),
            ],
          }
        : prize1),
      conditions:
{hold: {mint: holdMint.trim(), minimum: holdRaw, mode: holdMode}, xOnly: xOn && xOnly, allowlist: allowOn ? allowlist : null},
    };
  }

  async function create() {
    setProblem(null);
    setBusy(nftUsed ? "Storing the NFT's picture for good and preparing the drop…" : "Preparing the drop…");
    try {
      const p = await postJson<Prepared>("/api/drops/create", request());
      setPrepared(p);
      await send(p);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function retry() {
    if (prepared === null) return;
    setProblem(null);
    setBusy("Rebuilding the transactions…");
    try {
      const p = await postJson<Prepared>("/api/drops/create", {groupId: prepared.groupId});
      setPrepared(p);
      await send(p);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  const options: {mint: string; label: string; usable: boolean; reason: string | null}[] = [
    {mint: SOL_MINT, label: `SOL${holdings ? ` (${displayAmount(holdings.lamports, SOL)} held)` : ""}`, usable: true, reason: null},
    ...(holdings?.tokens ?? []).map((h) => ({
      mint: h.mint,
      label: h.token ? `${h.token.symbol ?? shortAddress(h.mint)} (${displayAmount(h.balance, h.token)} held)` : shortAddress(h.mint),
      usable: h.usable,
      reason: h.reason,
    })),
    {mint: NFT, label: "An NFT, minted for each claimer from the drop's picture", usable: imageUrl !== null && !extras.some((e) => e.kind === "nft"), reason: imageUrl === null ? "Upload the drop's picture first (step 2)." : null},
  ];
  const sel = places[current] ?? places[0]!;
  const mapPoints = places.flatMap((p, i) => (p.pin ? [{id: `p${i}`, lat: p.pin.lat, lng: p.pin.lng, radiusM: Number(p.radius) || 0, title: `Place ${i + 1}`, dim: i !== current, image: imageUrl}] : []));

  return (
    <div className="space-y-4">
      <h1 className="font-display text-3xl font-bold">New drop</h1>
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
        <div className="space-y-4">
          <Card className="space-y-3">
            <h2 className="text-lg font-semibold">1. Christmas Coin</h2>
            <p className="text-sm text-frost/80">Every drop is for Christmas Coin holders: a wallet must hold at least ${floorUsd} worth when it claims. Check the contract address.</p>
            <Field label="Christmas Coin contract address (CA)" hint={TOKEN_MINT ? "Filled in from the site's settings." : "Paste the token's mint address."}>
              <input className={`${inputClass} font-mono`} value={holdMint} onChange={(e) => setHoldMint(e.target.value.trim())} placeholder="Mint address" autoComplete="off" spellCheck={false} />
            </Field>
            {holdChecking ? <p className="text-sm text-frost/70">Checking it on chain…</p> : null}
            {holdProblem ? <Notice tone="error">{holdProblem}</Notice> : null}
            {holdToken !== null ? (
              <div className="flex items-center gap-3 rounded-xl bg-white/5 p-3 ring-1 ring-gold/60">
                {holdToken.imageUrl ? <img src={holdToken.imageUrl} alt="" className="h-12 w-12 rounded-full object-cover" /> : <span className="flex h-12 w-12 items-center justify-center rounded-full bg-white/10 text-xs">?</span>}
                <div className="text-sm">
                  <p className="font-semibold">
                    {holdToken.name ?? "No name"} {holdToken.symbol ? `(${holdToken.symbol})` : ""}
                  </p>
                  <p className="text-frost/70">Verified token mint on Solana · {holdToken.decimals} decimals</p>
                  <p className="text-xs text-frost/60">Check this is the right coin before you go on.</p>
                </div>
              </div>
            ) : null}
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="rounded-xl bg-white/5 p-3 text-sm ring-1 ring-white/15">
                <p className="text-frost/70">Minimum to hold</p>
                <p className="mt-0.5 font-semibold text-gold">${floorUsd} worth of {holdToken?.symbol ?? "Christmas Coin"}</p>
                <p className="mt-0.5 text-xs text-frost/60">
                  {floorRaw !== null && holdToken !== null ? `About ${displayAmount(floorRaw, holdToken)} ${holdToken.symbol ?? ""} at today's price. Worked out again at every claim.` : "Worked out from the price at every claim."}
                </p>
              </div>
              <Field label="Counted">
                <select className={inputClass} value={holdMode} onChange={(e) => setHoldMode(e.target.value === "snapshot" ? "snapshot" : "claim")}>
                  <option value="claim">When claiming</option>
                  <option value="snapshot">When the drop goes live and when claiming</option>
                </select>
              </Field>
            </div>
          </Card>

          <Card className="space-y-3">
            <h2 className="text-lg font-semibold">2. Name and picture</h2>
            <Field label="Name shown to claimers">
              <input className={inputClass} maxLength={60} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Christmas market, main square" />
            </Field>
            <Field label="Picture (optional)" hint="Shown as the drop's pin on the map and on its claim page; an NFT prize uses it as the NFT's image. Cropped to a square, location data removed.">
              <input type="file" accept="image/jpeg,image/png,image/webp" className="block w-full text-sm text-frost/80 file:mr-3 file:rounded-lg file:border-0 file:bg-white/10 file:px-3 file:py-2 file:text-snow" onChange={(e) => e.target.files?.[0] && void uploadPicture(e.target.files[0])} />
            </Field>
            {imageBusy ? <p className="text-sm text-frost/70">Uploading the picture…</p> : null}
            {imageUrl ? (
              <div className="flex items-center gap-3">
                <img src={imageUrl} alt="The drop's picture" className="h-16 w-16 rounded-full object-cover ring-2 ring-gold" />
                <button type="button" className="text-sm text-frost/70 underline" onClick={() => (setImageUrl(null), mint === NFT && setMint(SOL_MINT))}>
                  Remove
                </button>
              </div>
            ) : null}
            {imageProblem ? <Notice tone="error">{imageProblem}</Notice> : null}
          </Card>

          <Card className="space-y-3">
            <h2 className="text-lg font-semibold">3. The prize</h2>
            {holdingsError ? <Notice tone="error">{holdingsError}</Notice> : null}
            <div className="space-y-2">
              {options.map((o) => (
                <label key={o.mint} className={`flex items-start gap-2 rounded-lg p-2 ring-1 ${mint === o.mint ? "ring-gold" : "ring-white/10"} ${o.usable ? "" : "opacity-60"}`}>
                  <input type="radio" name="mint" disabled={!o.usable} checked={mint === o.mint} onChange={() => setMint(o.mint)} className="mt-1 accent-[#d9a93a]" />
                  <span className="text-sm">
                    {o.label}
                    {!o.usable && o.reason ? <span className="block text-xs text-gold-soft">{o.reason}</span> : null}
                  </span>
                </label>
              ))}
            </div>
            <Field label="Or paste a token mint" hint="Tokens with a transfer hook can't be used. A permanent delegate is only allowed for mints the team has listed (tokenized stocks).">
              <div className="flex gap-2">
                <input className={inputClass} value={pasted} onChange={(e) => setPasted(e.target.value)} placeholder="Mint address" />
                <button type="button" className="rounded-lg bg-white/10 px-4 font-semibold ring-1 ring-white/20 disabled:opacity-50" disabled={pasted.trim().length < 32} onClick={() => void checkPasted()}>
                  Use
                </button>
              </div>
            </Field>
            {pasteProblem ? <p className="text-sm text-gold-soft">{pasteProblem}</p> : null}
            {token && token.uiMultiplier !== 1 ? <Notice tone="warn">This token scales balances in wallets (×{token.uiMultiplier}). Enter amounts as wallets show them.</Notice> : null}
            {nftUsed ? (
              <Field label="NFT name" hint={`Each claim mints "${nftName.trim() || "Name"} #1", "#2" and so on. Up to 24 characters.`}>
                <input className={inputClass} maxLength={24} value={nftName} onChange={(e) => setNftName(e.target.value)} placeholder="Xmas Market 2026" />
              </Field>
            ) : null}
            <div className="grid grid-cols-2 gap-3">
              {!isNft ? (
                <Field label={`Per claim (${token?.symbol ?? "tokens"})`}>
                  <input className={inputClass} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
                </Field>
              ) : null}
              {several ? (
                <Field label="Claims at each place">
                  <input className={inputClass} inputMode="numeric" value={firstClaims} onChange={(e) => setFirstClaims(e.target.value.replace(/\D/g, ""))} />
                </Field>
              ) : null}
            </div>
            <ExtraPrizes
              extras={extras}
              setExtras={setExtras}
              wallet={wallet}
              holdings={(holdings?.tokens ?? []).filter((h) => h.usable)}
              nftAllowed={imageUrl !== null && !nftUsed}
              nftLabel={nftName.trim()}
              solHeld={holdings?.lamports ?? null}
            />
            {several ? <p className="text-xs text-frost/70">Each person chooses one of the prizes that still has claims left.</p> : null}
            {total !== null && token && !isNft ? (
              <p className="text-sm text-frost/80">
                Deposit for prize 1: <strong>{displayAmount(total.toString(), token)} {token.symbol}</strong>, plus a little SOL per claim so claimers need none.
              </p>
            ) : null}
          </Card>

          <Card className="space-y-3">
            <h2 className="text-lg font-semibold">5. Who can claim</h2>
            <p className="text-sm text-frost/80">
              People claim by <strong>being there</strong>: any holder inside the circle can claim once, with no code to scan. Every claim still passes the location, network and device checks, but a determined cheater can fake GPS, so keep each prize modest.
            </p>
            <label className="flex items-start gap-2 rounded-lg bg-white/5 p-3 text-sm ring-1 ring-white/10">
              <input type="checkbox" checked={crowd} onChange={(e) => setCrowd(e.target.checked)} className="mt-1 accent-[#d9a93a]" />
              <span>
                <strong>Crowd event (venue Wi-Fi)</strong>: many claimers will share one network, so the payout review allows lots of claims from one network. Only tick this for a real crowd venue.
              </span>
            </label>
            <p className="text-sm text-frost/80">
              Only wallets holding at least ${floorUsd} worth of {holdToken?.symbol ?? "Christmas Coin"} can claim (step 1).
            </p>
            <label className={`flex items-start gap-2 rounded-lg bg-white/5 p-3 text-sm ring-1 ring-white/10 ${xOn ? "" : "opacity-60"}`}>
              <input type="checkbox" disabled={!xOn} checked={xOn && xOnly} onChange={(e) => setXOnly(e.target.checked)} className="mt-1 accent-[#d9a93a]" />
              <span>
                <strong>Verified X accounts only</strong> (30+ days old, 10+ followers).
                {!xOn ? <span className="block text-xs text-gold-soft">{X_OFF_REASON} (X_CLIENT_ID is not set).</span> : null}
              </span>
            </label>
            <label className="flex items-start gap-2 rounded-lg bg-white/5 p-3 text-sm ring-1 ring-white/10">
              <input type="checkbox" checked={allowOn} onChange={(e) => setAllowOn(e.target.checked)} className="mt-1 accent-[#d9a93a]" />
              <span>
                <strong>Allowlist</strong>: only these wallets can claim (paste them, or load a CSV such as an earlier drop&apos;s export).
              </span>
            </label>
            {allowOn ? (
              <div className="space-y-2 pl-6">
                <textarea className={`${inputClass} h-28 font-mono text-xs`} value={allowText} onChange={(e) => setAllowText(e.target.value)} placeholder="One wallet per line" />
                <input type="file" accept=".csv,text/csv,text/plain" className="block text-sm text-frost/80" onChange={(e) => void e.target.files?.[0]?.text().then((t) => setAllowText((x) => `${x}\n${t}`))} />
                <p className="text-xs text-frost/70">{allowlist.length.toLocaleString("en-US")} wallets found.</p>
              </div>
            ) : null}
          </Card>

          <Card className="space-y-3">
            <h2 className="text-lg font-semibold">6. When</h2>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Opens">
                <input type="datetime-local" className={inputClass} value={opens} onChange={(e) => setOpens(e.target.value)} />
              </Field>
              <Field label="Ends" hint="Claims stop 5 minutes before the end, so every claim can still be paid.">
                <input type="datetime-local" className={inputClass} value={ends} onChange={(e) => setEnds(e.target.value)} />
              </Field>
            </div>
          </Card>
        </div>
        <div className="space-y-4 lg:sticky lg:top-4 lg:max-h-[calc(100vh-2rem)] lg:overflow-y-auto lg:pr-1">
          <Card className="space-y-3">
            <h2 className="text-lg font-semibold">4. The place{places.length > 1 ? "s" : ""}</h2>
            {places.length > 1 ? (
              <div className="flex flex-wrap gap-1.5">
                {places.map((p, i) => (
                  <button key={i} type="button" onClick={() => (setCurrent(i), p.pin && setFly({lat: p.pin.lat, lng: p.pin.lng, zoom: 16, key: Date.now()}))} className={`rounded-full px-3 py-1 text-xs ring-1 ${i === current ? "bg-gold text-pine-deep ring-gold" : "ring-white/20"}`}>
                    Place {i + 1}
                    {p.pin ? "" : " (no pin)"}
                  </button>
                ))}
              </div>
            ) : null}
            <div className="flex gap-2">
              <input className={inputClass} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search a place" onKeyDown={(e) => e.key === "Enter" && void search()} />
              <button type="button" className="rounded-lg bg-white/10 px-4 font-semibold ring-1 ring-white/20 disabled:opacity-50" disabled={query.trim().length < 2} onClick={() => void search()}>
                Find
              </button>
            </div>
            {results ? (
              <ul className="space-y-1 text-sm">
                {results.length === 0 ? <li className="text-frost/60">Nothing found.</li> : null}
                {results.map((p) => (
                  <li key={`${p.lat},${p.lng}`}>
                    <button
                      type="button"
                      className="text-left underline"
                      onClick={() => {
                        setResults(null);
                        setFly({lat: p.lat, lng: p.lng, zoom: 16, key: Date.now()});
                        void place(current, p.lat, p.lng);
                      }}
                    >
                      {p.name}
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
            <DropsMap points={mapPoints} onPick={(lat, lng) => void place(current, lat, lng)} fly={fly} className="h-80" label={`Tap to place ${places.length > 1 ? `place ${current + 1}` : "the drop"}`} />
            <Button
              tone="ghost"
              onClick={() =>
                void whereAmI().then(
                  (p) => {
                    setFly({lat: p.lat, lng: p.lng, zoom: 17, key: Date.now()});
                    void place(current, p.lat, p.lng);
                  },
                  () => setProblem("Your location couldn't be read."),
                )
              }
            >
              Pin where I&apos;m standing
            </Button>
            {sel.pin ? (
              <p className="text-sm text-frost/75">
                {places.length > 1 ? `Place ${current + 1}: ` : "Pin at "}
                {sel.pin.lat.toFixed(5)}, {sel.pin.lng.toFixed(5)} · {sel.countryBusy ? "finding country…" : sel.country ? `country ${sel.country}` : (sel.countryNote ?? "")}
              </p>
            ) : (
              <p className="text-sm text-frost/60">Tap the map to place the pin.</p>
            )}
            <Field label={`Claim radius: ${Number(sel.radius) >= 25 ? distanceText(Number(sel.radius)) : "?"}`} hint="Claimers must be inside this circle. 50-150 m suits most places; GPS in a city is often off by 20-30 m.">
              <input type="range" min={25} max={1000} step={5} value={Math.min(Number(sel.radius) || 100, 1000)} onChange={(e) => update(current, {radius: e.target.value})} className="w-full accent-[#d9a93a]" />
              <input className={`${inputClass} mt-2`} inputMode="numeric" value={sel.radius} onChange={(e) => update(current, {radius: e.target.value})} />
            </Field>
            {!several ? (
              <Field label="Claim limit at this place">
                <input className={inputClass} inputMode="numeric" value={sel.limit} onChange={(e) => update(current, {limit: e.target.value.replace(/\D/g, "")})} />
              </Field>
            ) : (
              <p className="text-sm text-frost/70">Each place pays up to {placeLimit(sel)} claims (the prizes&apos; claims added up).</p>
            )}
            <div className="flex flex-wrap gap-4 text-sm">
              {places.length < MAX_PLACES ? (
                <button
                  type="button"
                  className="text-gold underline underline-offset-4"
                  onClick={() => {
                    setPlaces((ps) => [...ps, newPlace(sel.limit, sel.radius)]);
                    setCurrent(places.length);
                  }}
                >
                  + Add another place
                </button>
              ) : null}
              {places.length > 1 ? (
                <button
                  type="button"
                  className="text-frost/70 underline underline-offset-4"
                  onClick={() => {
                    setPlaces((ps) => ps.filter((_, j) => j !== current));
                    setCurrent(0);
                  }}
                >
                  Remove place {current + 1}
                </button>
              ) : null}
            </div>
            {places.length > 1 ? (
              <label className={`flex items-start gap-2 rounded-lg bg-white/5 p-3 text-sm ring-1 ring-white/10 ${xOn ? "" : "opacity-60"}`}>
                <input type="checkbox" disabled={!xOn} checked={xOn && allowXMulti} onChange={(e) => setAllowXMulti(e.target.checked)} className="mt-1 accent-[#d9a93a]" />
                <span>
                  <strong>People with a verified X account can collect every place.</strong> Without it, everyone claims one place of this drop.
                  {!xOn ? <span className="block text-xs text-gold-soft">{X_OFF_REASON} (X_CLIENT_ID is not set).</span> : null}
                </span>
              </label>
            ) : null}
          </Card>

          <Card className="space-y-3">
            <h2 className="text-lg font-semibold">7. Create</h2>
            <p className="text-sm text-frost/75">
              Your wallet signs {places.length > 1 || several ? "a few transactions" : "one transaction"} that move the deposits into the drop&apos;s on-chain vaults. There&apos;s no fee; unclaimed prizes come back when you close the drop.
            </p>
            {prepared && prepared.notes.length > 0 ? (
              <div className="space-y-2">
                {prepared.notes.map((t) => (
                  <Notice key={t} tone="warn">
                    {t}
                  </Notice>
                ))}
              </div>
            ) : null}
            {prepared === null ? (
              <Button onClick={() => void create()} busy={busy !== null} disabledReason={busy === null ? blocked : null}>
                Create the drop
              </Button>
            ) : (
              <Button onClick={() => void retry()} busy={busy !== null} disabledReason={busy === null && account?.address !== wallet ? `Switch your wallet to ${shortAddress(wallet)}.` : null}>
                Try again
              </Button>
            )}
            {busy ? <p className="text-sm text-frost/85">{busy}</p> : null}
            {problem ? <Notice tone="error">{problem}</Notice> : null}
          </Card>
        </div>
      </div>
    </div>
  );
}
