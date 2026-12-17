"use client";

import Link from "next/link";
import {useCallback, useEffect, useMemo, useState} from "react";
import {forgetLinkedWallet, isPhone, linkedWallet, startConnect, startSignMessage, takeLinkReturn, type LinkApp} from "@/components/deeplink";
import {Badge, Button, Card, inputClass, Notice} from "@/components/ui";
import {connectWallet, disconnectWallet, useWallet} from "@/components/wallet";
import {explorerTx, VAPID_PUBLIC_KEY} from "@/lib/public-config";
import {
  ApiError,
  CLAIM_GRACE_M,
  claimSignInMessage,
  confirmDevice,
  displayAmount,
  distanceM,
  distanceText,
  dropPhase,
  followMe,
  forgetDevice,
  getJson,
  hasDevice,
  localTime,
  locationErrorText,
  passkeysSupported,
  perClaimText,
  postJson,
  pushSupported,
  registerDevice,
  shortAddress,
  signInToClaim,
  subscribePush,
  takeReadings,
  timeLeftText,
  isNftDrop,
  X_OFF_REASON,
  type DropConditions,
  type PrizeView,
  type PublicDrop,
  type TokenInfo,
  type XMe,
} from "./client";
import {CodeScanner, codeFromQr} from "./code-scanner";
import {DropsMap} from "./drops-map";

type Stage = "idle" | "sign" | "passkey" | "locating" | "sending";
const STAGE_TEXT: Record<Stage, string> = {idle: "", sign: "Sign the message in your wallet…", passkey: "Confirm with Face ID, fingerprint or PIN…", locating: "Reading your location (3 readings)…", sending: "Checking your claim…"};

const claimKey = (id: string) => `xmas:drop-claim:${id}`;
const codeKey = (id: string) => `xmas:drop-code:${id}`;

function read(key: string, session = false): string | null {
  try {
    return (session ? sessionStorage : localStorage).getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, value: string | null, session = false) {
  try {
    const s = session ? sessionStorage : localStorage;
    if (value === null) s.removeItem(key);
    else s.setItem(key, value);
  } catch {
    // Storage blocked: nothing survives a reload.
  }
}

/** What the X sign-in's return (`?x=`) means. */
const X_RETURN: Record<string, string> = {
  expired: "The X sign-in took too long or started in another browser. Try again.",
  cancelled: "X sign-in was cancelled.",
  failed: "X sign-in didn't work. Try again.",
  busy: "X is limiting requests right now. Try again in a few minutes.",
  off: `${X_OFF_REASON}.`,
};

interface ClaimState {
  readonly claimId: string;
  readonly status: "queued" | "paid" | "rejected";
  readonly paidSig: string | null;
}

/** The claim page: the code, a wallet, an optional passkey and three location readings; the server decides. */
export function ClaimFlow({id}: {id: string}) {
  const [drop, setDrop] = useState<PublicDrop | null>(null);
  const [token, setToken] = useState<TokenInfo | null>(null);
  const [prizeTokens, setPrizeTokens] = useState<(TokenInfo | null)[] | null>(null);
  const [conditions, setConditions] = useState<DropConditions | null>(null);
  const [holdToken, setHoldToken] = useState<TokenInfo | null>(null);
  const [held, setHeld] = useState<{wallet: string; raw: string} | null>(null);
  const [nft, setNft] = useState<{name: string; image: string} | null>(null);
  const [prize, setPrize] = useState<string | null>(null);
  const [xMe, setXMe] = useState<XMe | null>(null);
  const [xUrl, setXUrl] = useState<string | null>(null);
  const [xNote, setXNote] = useState<{text: string; ok: boolean} | null>(null);
  const [eligible, setEligible] = useState<{wallet: string; ok: boolean; reason?: string} | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [code, setCode] = useState("");
  const [codeProblem, setCodeProblem] = useState<string | null>(null);
  const {wallets, account, connecting, error: walletError} = useWallet();
  const [linked, setLinked] = useState<{app: LinkApp; address: string} | null>(null);
  const [signed, setSigned] = useState<{message: string; signature: string; address: string} | null>(null);
  const [usePasskey, setUsePasskey] = useState(true);
  const [canPasskey, setCanPasskey] = useState(false);
  const [phone, setPhone] = useState(false);
  const [stage, setStage] = useState<Stage>("idle");
  const [readings, setReadings] = useState(0);
  const [problem, setProblem] = useState<{text: string; retry: boolean} | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [claim, setClaim] = useState<ClaimState | null>(null);
  const [here, setHere] = useState<{lat: number; lng: number; accuracy: number} | null>(null);
  const [following, setFollowing] = useState(false);
  const [pushKey, setPushKey] = useState<string | null>(VAPID_PUBLIC_KEY);
  const [pushState, setPushState] = useState<"off" | "busy" | "on" | string>("off");

  const address = account?.address ?? linked?.address ?? null;
  const path = `/d/${id}`;

  // First load in the browser: the code from the QR link's #, a wallet app's answer, a past claim.
  useEffect(() => {
    /* eslint-disable react-hooks/set-state-in-effect */
    setPhone(isPhone());
    setCanPasskey(passkeysSupported());
    const fromHash = window.location.hash.slice(1);
    const ret = takeLinkReturn();
    const carried = ret?.carry.code;
    const initial = fromHash || carried || read(codeKey(id), true) || "";
    if (initial) {
      const r = codeFromQr(initial, id);
      if ("code" in r) {
        setCode(r.code);
        write(codeKey(id), r.code, true);
      }
    }
    // Back from X's sign-in: say how it went, then drop `?x=` from the address.
    const xBack = new URLSearchParams(window.location.search).get("x");
    if (xBack !== null) setXNote(xBack === "ok" ? {text: "X account connected.", ok: true} : {text: X_RETURN[xBack] ?? X_RETURN.failed!, ok: false});
    if (fromHash || xBack !== null) history.replaceState(null, "", window.location.pathname);
    setLinked(linkedWallet());
    if (ret?.kind === "error") setProblem({text: ret.message, retry: false});
    if (ret?.kind === "signed") setSigned({message: ret.message, signature: ret.signature, address: ret.address});
    const past = read(claimKey(id));
    if (past) setClaim({claimId: past, status: "queued", paidSig: null});
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [id]);

  useEffect(() => {
    getJson<{drop: PublicDrop; token: TokenInfo | null; prizeTokens?: (TokenInfo | null)[]; conditions: DropConditions | null; holdToken: TokenInfo | null; nft: {name: string; image: string} | null}>(`/api/drops/${id}`)
      .then((r) => {
        setDrop(r.drop);
        setToken(r.token);
        setPrizeTokens(r.prizeTokens ?? null);
        setConditions(r.conditions);
        setHoldToken(r.holdToken);
        setNft(r.nft);
        setPrize((p) => p ?? r.drop.prizes?.find((x) => x.claimsLeft > 0)?.id ?? null);
      })
      .catch((e: Error) => setLoadError(e.message));
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 15_000);
    return () => clearInterval(t);
  }, [id]);

  // X: whether it's set up here and who's signed in; then X's sign-in link, made before the tap.
  const loadX = useCallback(() => {
    getJson<XMe>("/api/x/me")
      .then((me) => {
        setXMe(me);
        if (!me.available || me.signedIn) {
          setXUrl(null);
          return;
        }
        return getJson<{url: string | null}>(`/api/x/start?back=${encodeURIComponent(`/d/${id}`)}`).then((r) => setXUrl(r.url));
      })
      .catch(() => setXMe({available: false, signedIn: false}));
  }, [id]);
  useEffect(() => {
    loadX();
  }, [loadX]);

  // With conditions: whether this wallet may claim, before the walk to the spot.
  useEffect(() => {
    if (conditions === null || address === null) return;
    let live = true;
    getJson<{ok: boolean; reason?: string}>(`/api/drops/${id}/eligible?wallet=${address}`).then(
      (r) => live && setEligible({wallet: address, ...r}),
      () => live && setEligible(null),
    );
    return () => {
      live = false;
    };
  }, [conditions, address, id, xMe?.signedIn]);

  // The connected wallet's balance of the coin it must hold.
  const holdMintNow = conditions?.hold?.mint ?? null;
  useEffect(() => {
    if (holdMintNow === null || address === null) return;
    let live = true;
    const read = () =>
      getJson<{balance: string | null}>(`/api/drops/token?mint=${holdMintNow}&owner=${address}`).then(
        (r) => live && r.balance !== null && setHeld({wallet: address, raw: r.balance}),
        () => undefined,
      );
    void read();
    const t = setInterval(() => void read(), 30_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [holdMintNow, address]);
  const holdNeed = conditions?.hold ? BigInt(conditions.hold.minimum) : null;
  const heldNow = held !== null && held.wallet === address ? BigInt(held.raw) : null;
  const holdText = (raw: bigint) => (holdToken ? `${displayAmount(raw.toString(), holdToken)} ${holdToken.symbol ?? "Christmas Coin"}` : `${raw} units`);

  async function xLogout() {
    await postJson("/api/x/logout").catch(() => undefined);
    setXNote(null);
    loadX();
  }

  useEffect(() => {
    if (pushKey !== null) return;
    getJson<{publicKey: string | null}>("/api/drops/push")
      .then((r) => setPushKey(r.publicKey))
      .catch(() => undefined);
  }, [pushKey]);

  // "On its way": follow the claim until it is paid (or refused by the review).
  useEffect(() => {
    if (claim === null || claim.status !== "queued") return;
    let stop = false;
    const poll = async () => {
      const r = await getJson<{status: ClaimState["status"]; paidSig: string | null}>(`/api/drops/claims/${claim.claimId}`).catch((e: unknown) => (e instanceof ApiError && e.status === 404 ? null : undefined));
      if (stop) return;
      if (r === null) {
        write(claimKey(id), null);
        setClaim(null);
        return;
      }
      if (r !== undefined && r.status !== "queued") setClaim({claimId: claim.claimId, status: r.status, paidSig: r.paidSig});
    };
    void poll();
    const t = setInterval(() => void poll(), 6_000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [claim, id]);

  useEffect(() => {
    if (!following) return;
    return followMe(setHere, (e) => {
      setFollowing(false);
      setProblem({text: locationErrorText(e), retry: false});
    });
  }, [following]);

  const phase = drop === null ? null : dropPhase(drop, now);
  const needsCode = drop?.type === "location_code";
  const away = here !== null && drop !== null ? Math.max(0, distanceM(here, drop) - drop.radiusM) : null;

  const blocked = useMemo((): string | null => {
    if (drop === null || phase === null) return "Loading the drop…";
    if (phase === "upcoming") return `This drop opens ${localTime(drop.opensAt)}.`;
    if (phase === "paused") return "The team has paused this drop for now.";
    if (phase === "full") return "Every claim has been taken.";
    if (phase === "closing") return "This drop has stopped taking claims; it ends in a few minutes.";
    if (phase === "ended") return "This drop has ended.";
    if (needsCode && code === "") return "Scan the QR code at the spot first (or type the code below).";
    if (address === null) return "Connect a Solana wallet first.";
    if (holdNeed !== null && heldNow !== null && heldNow < holdNeed) return `This wallet holds ${holdText(heldNow)}; the drop needs at least ${holdText(holdNeed)}.`;
    if (conditions?.xOnly && !xMe?.signedIn) return "This drop is for verified X accounts. Verify with X first.";
    if (eligible !== null && eligible.wallet === address && !eligible.ok) return eligible.reason ?? "This wallet can't claim this drop.";
    if (drop.prizes && drop.prizes.length > 1 && !drop.prizes.some((p) => p.id === prize && p.claimsLeft > 0)) return "Choose your prize.";
    if (away !== null && away > CLAIM_GRACE_M + here!.accuracy) return `You're about ${distanceText(away)} outside the drop's circle. Get closer first.`;
    return null;
  }, [drop, phase, needsCode, code, address, away, here, conditions, xMe, eligible, prize, holdNeed, heldNow, holdToken]);

  const setTypedCode = (raw: string) => {
    setCodeProblem(null);
    const r = codeFromQr(raw, id);
    if ("code" in r) {
      setCode(r.code);
      write(codeKey(id), r.code, true);
    } else setCodeProblem(r.error);
  };
  const onScanned = useCallback(
    (c: string) => {
      setCode(c);
      write(codeKey(id), c, true);
    },
    [id],
  );

  async function claimNow() {
    if (drop === null || address === null) return;
    setProblem(null);
    setNote(null);
    try {
      // 1. Wallet sign-in for this drop (free; no transaction).
      let sign = signed !== null && signed.address === address ? signed : null;
      if (sign === null) {
        setStage("sign");
        if (account !== null) sign = {...(await signInToClaim(account.address, drop.id)), address};
        else if (linked !== null) {
          const message = await claimSignInMessage(linked.address, drop.id);
          startSignMessage(message, path, code ? {code} : undefined);
          return; // the wallet app brings the person back here with the signature
        } else throw new Error("Connect a Solana wallet first.");
      }
      // 2. The phone's passkey, when chosen. If it can't be made, the claim carries on without it.
      let passkey: unknown = undefined;
      if (usePasskey && canPasskey) {
        setStage("passkey");
        try {
          if (!hasDevice()) await registerDevice();
          passkey = await confirmDevice();
        } catch {
          setNote("The passkey step didn't work on this phone, so the claim went ahead without it.");
        }
      }
      // 3. Three location readings.
      setStage("locating");
      setReadings(0);
      let rs;
      try {
        rs = await takeReadings((_, n) => setReadings(n));
      } catch (e) {
        throw new Error(locationErrorText(e));
      }
      // 4. The server decides.
      setStage("sending");
      const r = await postJson<{claimId: string; status: "queued"; message: string}>(`/api/drops/${drop.id}/claim`, {
        message: sign.message,
        signature: sign.signature,
        readings: rs,
        ...(passkey !== undefined ? {passkey} : {}),
        ...(needsCode ? {code} : {}),
        ...(drop.prizes && drop.prizes.length > 1 && prize !== null ? {prize} : {}),
      });
      setSigned(null);
      write(claimKey(drop.id), r.claimId);
      write(codeKey(drop.id), null, true);
      setClaim({claimId: r.claimId, status: "queued", paidSig: null});
    } catch (e) {
      // A spent or refused sign-in can't be used again.
      setSigned(null);
      if (e instanceof ApiError && e.status === 401 && /passkey/i.test(e.message)) forgetDevice();
      setProblem({text: e instanceof Error ? e.message : String(e), retry: e instanceof ApiError && e.retry});
    } finally {
      setStage("idle");
    }
  }

  async function pingMe() {
    if (claim === null || pushKey === null) return;
    setPushState("busy");
    try {
      await subscribePush(claim.claimId, pushKey);
      setPushState("on");
    } catch (e) {
      setPushState(e instanceof Error ? e.message : "Notifications couldn't be turned on.");
    }
  }

  if (loadError !== null)
    return (
      <Card>
        <p className="text-lg font-semibold">{loadError}</p>
        <Link href="/drops" className="mt-3 inline-block text-gold underline">
          See all drops
        </Link>
      </Card>
    );
  if (drop === null) return <p className="text-frost/70">Loading the drop…</p>;

  const prizes = drop.prizes && drop.prizes.length > 1 ? drop.prizes : null;
  const prizeLabel = (p: Pick<PrizeView, "mint" | "tokenProgram" | "amountPerClaim">, t: TokenInfo | null) => (isNftDrop(p) ? `an NFT${nft ? ` (${nft.name})` : ""}` : perClaimText(p, t));
  const chosenAt = prizes === null ? -1 : prizes.findIndex((p) => p.id === prize);
  const amount = chosenAt >= 0 ? prizeLabel(prizes![chosenAt]!, prizeTokens?.[chosenAt] ?? null) : prizes !== null ? prizes.map((p, i) => prizeLabel(p, prizeTokens?.[i] ?? null)).join(" or ") : prizeLabel(drop, token);

  if (claim !== null) {
    return (
      <div className="space-y-4">
        <Card className="text-center">
          {claim.status === "paid" ? (
            <>
              <p className="text-5xl" aria-hidden>🎁</p>
              <h2 className="mt-2 font-display text-3xl font-bold text-gold">It&apos;s landed!</h2>
              <p className="mt-2 text-frost/85">{amount} is in your wallet. Merry Christmas!</p>
              {claim.paidSig ? (
                <a href={explorerTx(claim.paidSig)} target="_blank" rel="noreferrer" className="mt-3 inline-block text-gold underline">
                  See the payout on Solscan
                </a>
              ) : null}
            </>
          ) : claim.status === "rejected" ? (
            <>
              <h2 className="font-display text-2xl font-bold">This claim wasn&apos;t paid</h2>
              <p className="mt-2 text-frost/85">The team&apos;s review refused it. If you think that&apos;s a mistake, get in touch with the team.</p>
            </>
          ) : (
            <>
              <p className="text-5xl" aria-hidden>🛷</p>
              <h2 className="mt-2 font-display text-3xl font-bold text-gold">On its way</h2>
              <p className="mt-2 text-frost/85">{amount} is heading to your wallet: usually about 3 minutes. You can close this page; it&apos;ll still arrive.</p>
              <p className="mt-3 text-sm text-frost/60" aria-live="polite">
                Checking every few seconds…
              </p>
            </>
          )}
        </Card>
        {claim.status === "queued" ? (
          <Card>
            <h3 className="font-semibold">Ping me when it lands</h3>
            <p className="mt-1 text-sm text-frost/75">A notification on this phone when the prize reaches your wallet.</p>
            <div className="mt-3">
              <Button
                tone="gold"
                onClick={() => void pingMe()}
                busy={pushState === "busy"}
                disabledReason={
                  pushKey === null
                    ? "Notifications aren't switched on for this site yet."
                    : !pushSupported()
                      ? "This browser can't show notifications. On iPhone, add this site to your Home Screen first."
                      : pushState === "on"
                        ? "Done: you'll get a ping."
                        : null
                }
              >
                Turn on the ping
              </Button>
              {pushState !== "off" && pushState !== "busy" && pushState !== "on" ? <p className="mt-2 text-sm text-gold-soft">{pushState}</p> : null}
            </div>
          </Card>
        ) : null}
        <Link href="/drops" className="block text-center text-gold underline">
          Find more drops
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <Card>
        <div className="flex items-start justify-between gap-3">
          <span className="flex items-center gap-3">
            {drop.imageUrl ? <img src={drop.imageUrl} alt="" className="h-16 w-16 shrink-0 rounded-full object-cover ring-2 ring-gold" /> : null}
            <h1 className="font-display text-3xl font-bold">{drop.title}</h1>
          </span>
          {phase ? <Badge tone={phase === "open" ? "red" : "grey"}>{phase === "open" ? "Open" : phase}</Badge> : null}
        </div>
        <p className="mt-2 font-display text-2xl text-gold">{prizes ? `${amount}: one per claim` : `${amount} per claim`}</p>
        <p className="mt-1 text-sm text-frost/75">
          {drop.claimsLeft} of {drop.claimLimit} left · {phase === "upcoming" ? `opens ${localTime(drop.opensAt)}` : `ends in ${timeLeftText(drop.expiresAt - now)}`} · claim within {distanceText(drop.radiusM)} of the pin
        </p>
        {token && token.uiMultiplier !== 1 ? <p className="mt-1 text-xs text-frost/60">Amount shown as your wallet shows it (this token scales its balances).</p> : null}
        {holdNeed !== null ? (
          <p className="mt-3 rounded-lg bg-white/5 px-3 py-2 text-sm ring-1 ring-gold/50">
            For Christmas Coin holders: your wallet must hold at least{" "}
            <strong>{conditions?.hold?.minUsd ? `$${conditions.hold.minUsd} worth` : holdText(holdNeed)}</strong>
            {conditions?.hold?.minUsd ? ` (about ${holdText(holdNeed)} at today's price)` : ""}
            {conditions?.hold?.mode === "snapshot" ? ", and must have held it when the drop went live" : ""}.
          </p>
        ) : null}
        {drop.allowXMulti ? <p className="mt-1 text-xs text-frost/70">This drop has several places. With a verified X account you can collect at every one; otherwise one place per person.</p> : null}
        {conditions !== null && (conditions.hold || conditions.xOnly || conditions.allowlist) ? (
          <p className="mt-2 text-sm text-frost/85">
            Who can claim:{" "}
            {[conditions.hold ? "Christmas Coin holders" : null, conditions.xOnly ? "verified X accounts" : null, conditions.allowlist ? "wallets on the team's list" : null]
              .filter(Boolean)
              .join(", ")}
            .
          </p>
        ) : null}
      </Card>

      {prizes !== null ? (
        <Card>
          <h2 className="font-semibold">Choose your prize</h2>
          <div className="mt-2 space-y-2" role="radiogroup">
            {prizes.map((p, i) => (
              <label key={p.id} className={`flex items-center justify-between gap-2 rounded-lg p-3 ring-1 ${prize === p.id ? "ring-gold" : "ring-white/10"} ${p.claimsLeft > 0 ? "" : "opacity-50"}`}>
                <span className="flex items-center gap-2">
                  <input type="radio" name="prize" disabled={p.claimsLeft <= 0} checked={prize === p.id} onChange={() => setPrize(p.id)} className="accent-[#d9a93a]" />
                  {prizeLabel(p, prizeTokens?.[i] ?? null)}
                </span>
                <span className="text-xs text-frost/70">{p.claimsLeft > 0 ? `${p.claimsLeft} left` : "all taken"}</span>
              </label>
            ))}
          </div>
        </Card>
      ) : null}

      <DropsMap points={[{id: drop.id, lat: drop.lat, lng: drop.lng, radiusM: drop.radiusM, title: drop.title, image: drop.imageUrl ?? null}]} start={{lat: drop.lat, lng: drop.lng, zoom: 15}} user={here} className="h-64" label="Where this drop is" />
      <div className="flex flex-col gap-2 sm:flex-row">
        <Button tone="ghost" onClick={() => setFollowing(!following)} className="sm:flex-1">
          {following ? "Stop showing my position" : "How far am I?"}
        </Button>
        <a href={`https://www.google.com/maps/dir/?api=1&destination=${drop.lat},${drop.lng}`} target="_blank" rel="noreferrer" className="inline-flex min-h-12 items-center justify-center rounded-xl bg-white/5 px-5 font-semibold ring-1 ring-white/20 hover:bg-white/10 sm:flex-1">
          Directions
        </a>
      </div>
      {away !== null ? <Notice tone={away <= CLAIM_GRACE_M ? "ok" : "info"}>{away <= CLAIM_GRACE_M ? "You're inside the drop's circle." : `About ${distanceText(away)} to the edge of the circle.`}</Notice> : null}

      {needsCode ? (
        <Card>
          <h2 className="font-semibold">1. The code at the spot</h2>
          {code ? (
            <p className="mt-2 text-sm text-frost/85">
              Code ready <span aria-hidden>✓</span>
              {drop.codeKind === "rotating" ? " (it changes every 30 seconds, so claim soon after scanning)" : ""}
            </p>
          ) : (
            <div className="mt-2 space-y-3">
              <p className="text-sm text-frost/80">{drop.codeKind === "rotating" ? "Scan the QR code on the screen at the spot." : "Scan the QR code on the card you were given."} Your phone's camera app opens this page with the code filled in.</p>
              <CodeScanner dropId={drop.id} onCode={onScanned} />
              <input className={inputClass} placeholder="Or type the code" autoCapitalize="characters" onBlur={(e) => e.target.value && setTypedCode(e.target.value)} />
              {codeProblem ? <p className="text-sm text-gold-soft">{codeProblem}</p> : null}
            </div>
          )}
        </Card>
      ) : null}

      <Card>
        <h2 className="font-semibold">{needsCode ? "2." : "1."} Your Solana wallet</h2>
        {address !== null ? (
          <div className="mt-2 flex items-center justify-between gap-3 text-sm">
            <span>
              Connected: <code>{shortAddress(address)}</code>
            </span>
            <button
              type="button"
              className="text-gold underline"
              onClick={() => {
                if (account !== null) void disconnectWallet();
                forgetLinkedWallet();
                setLinked(null);
                setSigned(null);
              }}
            >
              Switch
            </button>
          </div>
        ) : (
          <div className="mt-3 space-y-2">
            {wallets.map((w) => (
              <Button key={w.name} tone="ghost" busy={connecting} onClick={() => void connectWallet(w)}>
                Connect {w.name}
              </Button>
            ))}
            {wallets.length === 0 && phone ? (
              <>
                <Button tone="ghost" onClick={() => startConnect("phantom", path, code ? {code} : undefined)}>
                  Connect Phantom
                </Button>
                <Button tone="ghost" onClick={() => startConnect("solflare", path, code ? {code} : undefined)}>
                  Connect Solflare
                </Button>
                <p className="text-xs text-frost/60">Your wallet app opens to approve, then brings you back to this page in your browser.</p>
              </>
            ) : null}
            {wallets.length === 0 && !phone ? <Notice>No Solana wallet found in this browser. Install Phantom or Solflare, or open this page on your phone.</Notice> : null}
            {walletError ? <p className="text-sm text-gold-soft">{walletError}</p> : null}
          </div>
        )}
        {signed !== null ? <p className="mt-2 text-sm text-frost/80">Signed in. Press Claim to finish.</p> : null}
        {address !== null && holdNeed !== null ? (
          <p className={`mt-2 text-sm ${heldNow !== null && heldNow < holdNeed ? "text-gold-soft" : "text-frost/80"}`}>
            {heldNow === null ? "Reading your Christmas Coin balance…" : `You hold ${holdText(heldNow)} (at least ${holdText(holdNeed)} needed).`}
          </p>
        ) : null}
        {eligible !== null && eligible.wallet === address && !eligible.ok ? (
          <div className="mt-2">
            <Notice tone="warn">{eligible.reason ?? "This wallet can't claim this drop."}</Notice>
          </div>
        ) : null}
      </Card>

      <Card>
        <h2 className="font-semibold">Your X account {conditions?.xOnly ? "(required)" : "(optional)"}</h2>
        <p className="mt-1 text-sm text-frost/75">
          A verified X account (30+ days old, 10+ followers) shows you&apos;re a real person{drop.allowXMulti ? " and lets you collect every place of this drop" : ""}. We only read your account&apos;s age and follower count; we never post.
        </p>
        <div className="mt-3">
          {xMe?.signedIn ? (
            <div className="flex items-center justify-between gap-3 text-sm">
              <span>
                Signed in as <strong>@{xMe.login}</strong>
              </span>
              <button type="button" className="text-gold underline" onClick={() => void xLogout()}>
                Sign out of X
              </button>
            </div>
          ) : xMe?.available && xUrl !== null ? (
            <a href={xUrl} className="flex min-h-12 items-center justify-center rounded-xl bg-white/5 px-5 font-semibold ring-1 ring-white/20 hover:bg-white/10">
              Verify with X
            </a>
          ) : (
            <Button tone="ghost" disabledReason={xMe === null ? "Checking X…" : `${X_OFF_REASON}.`}>
              Verify with X
            </Button>
          )}
        </div>
        {xNote !== null ? (
          <div className="mt-2">
            <Notice tone={xNote.ok ? "ok" : "warn"}>{xNote.text}</Notice>
          </div>
        ) : null}
      </Card>

      <Card>
        <h2 className="font-semibold">{needsCode ? "3." : "2."} Claim</h2>
        <p className="mt-1 text-sm text-frost/75">
          You&apos;ll sign a free sign-in message (no transaction), then your phone takes three precise location readings. We check them, your network and the code on our server.{" "}
          <Link href="/privacy" className="text-gold underline">
            What we keep
          </Link>
          .
        </p>
        {canPasskey ? (
          <label className="mt-3 flex items-start gap-2 text-sm">
            <input type="checkbox" checked={usePasskey} onChange={(e) => setUsePasskey(e.target.checked)} className="mt-1 accent-[#d9a93a]" />
            <span>Use a passkey on this phone (Face ID, fingerprint or PIN). Recommended: it ties claims to this phone rather than to your wallet.</span>
          </label>
        ) : null}
        <div className="mt-4">
          <Button onClick={() => void claimNow()} busy={stage !== "idle"} disabledReason={stage === "idle" ? blocked : null}>
            Claim {amount}
          </Button>
        </div>
        {stage !== "idle" ? (
          <p className="mt-3 text-sm text-frost/85" aria-live="polite">
            {STAGE_TEXT[stage]}
            {stage === "locating" ? ` ${readings}/3` : ""}
          </p>
        ) : null}
        {note ? (
          <div className="mt-3">
            <Notice tone="warn">{note}</Notice>
          </div>
        ) : null}
        {problem ? (
          <div className="mt-3">
            <Notice tone={problem.retry ? "warn" : "error"}>
              {problem.text}
              {problem.retry ? " Nothing was used up: try again in a minute." : ""}
            </Notice>
          </div>
        ) : null}
      </Card>
      <p className="text-center text-xs text-frost/55">For Christmas Coin holders. Prizes are promotional and not guaranteed. You don&apos;t need any SOL to claim.</p>
    </div>
  );
}
