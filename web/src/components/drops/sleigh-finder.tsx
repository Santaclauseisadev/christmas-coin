"use client";

/**
 * "Find a sleigh drop near me": a personal drop placed for this wallet at a safe public spot a short
 * walk away. The page asks for it with one location reading, then, while it stays open, sends a
 * reading every 25 seconds so the server can see the walk; at the spot, the claim works like any
 * drop's (wallet sign-in, optional passkey, three readings). The server decides everything.
 */
import Link from "next/link";
import {useCallback, useEffect, useRef, useState} from "react";
import {Button, Card, Notice} from "@/components/ui";
import {connectWallet, signMessage, useWallet} from "@/components/wallet";
import {SITE_URL, TOKEN_MINT, TOKEN_SYMBOL, explorerTx} from "@/lib/public-config";
import {
  ApiError,
  CLAIM_GRACE_M,
  confirmDevice,
  distanceM,
  distanceText,
  forgetDevice,
  getJson,
  hasDevice,
  locationErrorText,
  passkeysSupported,
  postJson,
  registerDevice,
  shortAddress,
  takeReadings,
  type XMe,
} from "./client";

export interface SleighSpawn {
  readonly id: string;
  readonly lat: number;
  readonly lng: number;
  readonly radiusM: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly status: "active" | "claimed" | "expired" | "cancelled";
  readonly claimId: string | null;
  readonly trailCount?: number;
  readonly tweeted?: boolean;
}

interface SleighStatus {
  readonly enabled: boolean;
  readonly settings: {prizeLamports: string; prizeUsd?: number; minDistanceM: number; maxDistanceM: number; timeLimitMin: number; claimRadiusM: number; requireX: boolean; requireTweet?: boolean; maxSpeedKmh: number};
  readonly pot: {id: string; endsAt: number; spawnUntil: number; left: number; prizeLamports: string} | null;
  readonly blocked: string | null;
  readonly doneToday: boolean;
  readonly active: SleighSpawn | null;
}

interface Fix {
  readonly lat: number;
  readonly lng: number;
  readonly accuracy: number;
  readonly at: number;
}

const TRACK_EVERY_MS = 25_000;
const MELTED = "This sleigh drop melted. Try again tomorrow.";
const solText = (lamports: string) => `${(Number(lamports) / 1e9).toLocaleString("en-US", {maximumFractionDigits: 4})} SOL`;
const clock = (secs: number) => `${Math.floor(Math.max(0, secs) / 60)}:${String(Math.max(0, secs) % 60).padStart(2, "0")}`;

/** One precise, fresh reading with its own timestamp. */
function oneReading(): Promise<Fix> {
  return new Promise((resolve, reject) => {
    if (typeof navigator === "undefined" || !("geolocation" in navigator)) {
      reject(new Error("This browser can't read your location."));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy, at: p.timestamp}),
      reject,
      {enableHighAccuracy: true, maximumAge: 0, timeout: 20_000},
    );
  });
}

/** Signs this wallet into sleigh drops (one free message), unless it already is. */
async function ensureSession(wallet: string): Promise<void> {
  const s = await getJson<{signedIn: boolean; wallet?: string}>("/api/sleigh/session").catch(() => ({signedIn: false}) as {signedIn: boolean; wallet?: string});
  if (s.signedIn && s.wallet === wallet) return;
  const {message} = await postJson<{message: string}>("/api/drops/auth/nonce", {wallet, purpose: "sleigh"});
  await postJson("/api/sleigh/session", {message, signature: await signMessage(message)});
}

export function SleighFinder({onChange}: {onChange: (v: {sleigh: SleighSpawn | null; here: {lat: number; lng: number} | null}) => void}) {
  const {wallets, account, connecting, error: walletError} = useWallet();
  const address = account?.address ?? null;
  const [status, setStatus] = useState<SleighStatus | null>(null);
  const [xMe, setXMe] = useState<XMe | null>(null);
  const [xUrl, setXUrl] = useState<string | null>(null);
  const [spawn, setSpawn] = useState<SleighSpawn | null>(null);
  const [here, setHere] = useState<Fix | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<{text: string; retry: boolean} | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [usePasskey, setUsePasskey] = useState(true);
  const [canPasskey, setCanPasskey] = useState(false);
  const [claim, setClaim] = useState<{id: string; status: "queued" | "paid" | "rejected"; paidSig: string | null} | null>(null);
  const hereRef = useRef<Fix | null>(null);

  const load = useCallback(() => {
    getJson<SleighStatus>(`/api/sleigh${address ? `?wallet=${address}` : ""}`)
      .then((s) => {
        setStatus(s);
        if (s.active !== null) setSpawn((cur) => (cur === null || cur.id === s.active!.id ? s.active : cur));
      })
      .catch(() => setStatus(null));
  }, [address]);

  useEffect(() => {
    load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, [load]);

  useEffect(() => {
    /* eslint-disable-next-line react-hooks/set-state-in-effect */
    setCanPasskey(passkeysSupported());
    getJson<XMe>("/api/x/me")
      .then((me) => {
        setXMe(me);
        if (me.available && !me.signedIn) void getJson<{url: string | null}>(`/api/x/start?back=${encodeURIComponent("/drops")}`).then((r) => setXUrl(r.url), () => undefined);
      })
      .catch(() => setXMe({available: false, signedIn: false}));
  }, []);

  const live = spawn !== null && spawn.status === "active";
  const left = spawn === null ? 0 : spawn.expiresAt - now;
  const melted = spawn !== null && (spawn.status === "expired" || (spawn.status === "active" && left <= 0));

  // The clock, every second while a sleigh drop is out.
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1_000);
    return () => clearInterval(t);
  }, [live]);

  // Follow the phone while the sleigh drop is live (and the page open), for the distance and the walk.
  useEffect(() => {
    if (!live || melted || typeof navigator === "undefined" || !("geolocation" in navigator)) return;
    const id = navigator.geolocation.watchPosition(
      (p) => {
        const f = {lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy, at: p.timestamp};
        hereRef.current = f;
        setHere(f);
      },
      (e) => {
        if (e.code === 1) setProblem({text: locationErrorText(e), retry: false});
      },
      {enableHighAccuracy: true, maximumAge: 5_000, timeout: 30_000},
    );
    return () => navigator.geolocation.clearWatch(id);
  }, [live, melted]);

  // Send a reading of the walk every 25 seconds.
  const spawnId = spawn?.id ?? null;
  useEffect(() => {
    if (!live || melted || spawnId === null) return;
    let stop = false;
    const send = async () => {
      const f = hereRef.current !== null && Date.now() - hereRef.current.at < 20_000 ? hereRef.current : await oneReading().catch(() => null);
      if (stop || f === null) return;
      try {
        const r = await postJson<{count: number; warning: string | null; spawn: SleighSpawn}>(`/api/sleigh/${spawnId}/track`, {reading: f});
        if (!stop) {
          setWarning(r.warning);
          setSpawn(r.spawn);
        }
      } catch (e) {
        if (!stop && e instanceof ApiError && e.status === 410) setSpawn((s) => (s === null ? s : {...s, status: "expired"}));
      }
    };
    void send();
    const t = setInterval(() => void send(), TRACK_EVERY_MS);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [live, melted, spawnId]);

  // Follow a queued claim until it is paid.
  useEffect(() => {
    if (claim === null || claim.status !== "queued") return;
    let stop = false;
    const poll = async () => {
      const r = await getJson<{status: "queued" | "paid" | "rejected"; paidSig: string | null}>(`/api/drops/claims/${claim.id}`).catch(() => null);
      if (!stop && r !== null && r.status !== "queued") setClaim({id: claim.id, status: r.status, paidSig: r.paidSig});
    };
    const t = setInterval(() => void poll(), 6_000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [claim]);

  const shown = live && !melted ? spawn : null;
  const hereLL = here === null ? null : {lat: here.lat, lng: here.lng};
  useEffect(() => {
    onChange({sleigh: shown, here: shown === null ? null : hereLL});
    // Only the spot and the rounded position matter to the map.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown?.id, shown?.lat, shown?.lng, hereLL?.lat, hereLL?.lng]);

  async function find() {
    if (address === null) return;
    setProblem(null);
    setWarning(null);
    try {
      setBusy("Sign the free message in your wallet…");
      await ensureSession(address);
      setBusy("Finding where you are…");
      let f: Fix;
      try {
        f = await oneReading();
      } catch (e) {
        throw new Error(locationErrorText(e));
      }
      hereRef.current = f;
      setHere(f);
      setBusy("Looking for a safe spot nearby…");
      const r = await postJson<{spawn: SleighSpawn}>("/api/sleigh/spawn", {reading: f});
      setSpawn(r.spawn);
      setClaim(null);
      setNow(Math.floor(Date.now() / 1000));
      load();
    } catch (e) {
      setProblem({text: e instanceof Error ? e.message : String(e), retry: e instanceof ApiError && e.retry});
    } finally {
      setBusy(null);
    }
  }

  async function claimIt() {
    if (spawn === null || address === null) return;
    setProblem(null);
    try {
      setBusy("Sign the message in your wallet…");
      const {message} = await postJson<{message: string}>("/api/drops/auth/nonce", {wallet: address, purpose: "claim", spawnId: spawn.id});
      const signature = await signMessage(message);
      let passkey: unknown = undefined;
      if (usePasskey && canPasskey) {
        setBusy("Confirm with Face ID, fingerprint or PIN…");
        try {
          if (!hasDevice()) await registerDevice();
          passkey = await confirmDevice();
        } catch {
          passkey = undefined;
        }
      }
      setBusy("Reading your location (3 readings)…");
      let readings;
      try {
        readings = await takeReadings(() => undefined);
      } catch (e) {
        throw new Error(locationErrorText(e));
      }
      setBusy("Checking your claim…");
      const r = await postJson<{claimId: string}>(`/api/sleigh/${spawn.id}/claim`, {message, signature, readings, ...(passkey !== undefined ? {passkey} : {})});
      setClaim({id: r.claimId, status: "queued", paidSig: null});
      setSpawn({...spawn, status: "claimed", claimId: r.claimId});
      load();
    } catch (e) {
      if (e instanceof ApiError && e.status === 401 && /passkey/i.test(e.message)) forgetDevice();
      if (e instanceof ApiError && e.status === 410) setSpawn({...spawn, status: "expired"});
      setProblem({text: e instanceof Error ? e.message : String(e), retry: e instanceof ApiError && e.retry});
    } finally {
      setBusy(null);
    }
  }

  const prize = status?.pot ? solText(status.pot.prizeLamports) : status ? `$${status.settings.prizeUsd ?? 5} in SOL` : null;
  const away = shown !== null && here !== null ? Math.max(0, distanceM(here, shown) - shown.radiusM) : null;
  const inside = away !== null && here !== null && away <= CLAIM_GRACE_M + Math.min(here.accuracy, 30);
  const needTweet = status?.settings.requireTweet === true && spawn !== null && spawn.status === "active" && spawn.tweeted !== true;
  const needX = status?.settings.requireX === true && xMe !== null && !xMe.signedIn;

  let blocked: string | null = status === null ? "Checking sleigh drops…" : status.blocked;
  if (blocked === null && needX) blocked = xMe?.available ? "Verify your X account first." : "X verification isn't set up yet, and sleigh drops need it.";

  if (claim !== null) {
    return (
      <Card className="text-center ring-2 ring-gold">
        <p className="text-5xl" aria-hidden>
          🛷
        </p>
        {claim.status === "paid" ? (
          <>
            <h2 className="mt-2 font-display text-2xl font-bold text-gold">Your sleigh drop landed!</h2>
            <p className="mt-1 text-frost/85">{prize} is in your wallet. Merry Christmas! Come back tomorrow for another.</p>
            {claim.paidSig ? (
              <a href={explorerTx(claim.paidSig)} target="_blank" rel="noreferrer" className="mt-2 inline-block text-gold underline">
                See the payout on Solscan
              </a>
            ) : null}
          </>
        ) : claim.status === "rejected" ? (
          <>
            <h2 className="mt-2 font-display text-2xl font-bold">This claim wasn&apos;t paid</h2>
            <p className="mt-1 text-frost/85">The team&apos;s review refused it. If you think that&apos;s a mistake, get in touch with the team.</p>
          </>
        ) : (
          <>
            <h2 className="mt-2 font-display text-2xl font-bold text-gold">On its way</h2>
            <p className="mt-1 text-frost/85">{prize} is heading to your wallet: usually about 3 minutes. You can close this page now.</p>
          </>
        )}
      </Card>
    );
  }

  if (shown !== null) {
    const apple = `https://maps.apple.com/?daddr=${shown.lat},${shown.lng}&dirflg=w`;
    const google = `https://www.google.com/maps/dir/?api=1&destination=${shown.lat},${shown.lng}&travelmode=walking`;
    return (
      <Card className="ring-2 ring-gold">
        <div className="flex items-start justify-between gap-3">
          <h2 className="font-display text-2xl font-bold">
            <span aria-hidden>🛷 </span>Your sleigh drop
          </h2>
          <p className="font-display text-3xl font-bold tabular-nums text-gold" aria-label={`${Math.ceil(left / 60)} minutes left`}>
            {clock(left)}
          </p>
        </div>
        <p className="mt-1 text-frost/85">
          {prize} is waiting at the pin with the little sleigh. Get within {shown.radiusM} m of it before the clock runs out.
        </p>
        <p className="mt-2 text-lg font-semibold" aria-live="polite">
          {away === null ? "Finding your position…" : inside ? "You're there!" : `${distanceText(away)} to go`}
        </p>
        <div className="mt-3 grid grid-cols-2 gap-2">
          <a href={apple} target="_blank" rel="noreferrer" className="inline-flex min-h-12 items-center justify-center rounded-xl bg-white/5 px-3 text-center font-semibold ring-1 ring-white/20 hover:bg-white/10">
            Open in Apple Maps
          </a>
          <a href={google} target="_blank" rel="noreferrer" className="inline-flex min-h-12 items-center justify-center rounded-xl bg-white/5 px-3 text-center font-semibold ring-1 ring-white/20 hover:bg-white/10">
            Open in Google Maps
          </a>
        </div>
        <div className="mt-3">
          <Notice tone="warn">
            <strong>Walk, don&apos;t drive. Watch the road.</strong> Keep this page open while you walk: your walk is only followed while it is, and the claim needs it.
          </Notice>
        </div>
        {warning ? (
          <div className="mt-2">
            <Notice tone="error">{warning}</Notice>
          </div>
        ) : null}
        {needTweet ? <TweetStep spawnId={shown.id} onDone={(s) => setSpawn(s)} /> : null}
        {canPasskey ? (
          <label className="mt-3 flex items-start gap-2 text-sm">
            <input type="checkbox" checked={usePasskey} onChange={(e) => setUsePasskey(e.target.checked)} className="mt-1 accent-[#d9a93a]" />
            <span>Use a passkey on this phone (Face ID, fingerprint or PIN).</span>
          </label>
        ) : null}
        <div className="mt-3">
          <Button onClick={() => void claimIt()} busy={busy !== null} disabledReason={busy !== null ? null : needTweet ? `Post about $${TOKEN_SYMBOL} on X and add the link first.` : inside ? null : "Get inside the sleigh's circle to claim."}>
            Claim {prize}
          </Button>
        </div>
        {busy ? <p className="mt-2 text-sm text-frost/85">{busy}</p> : null}
        {problem ? (
          <div className="mt-2">
            <Notice tone={problem.retry ? "warn" : "error"}>{problem.text}</Notice>
          </div>
        ) : null}
      </Card>
    );
  }

  return (
    <Card className="ring-1 ring-gold/60">
      <h2 className="font-display text-xl font-bold">
        <span aria-hidden>🛷 </span>Sleigh drops
      </h2>
      <p className="mt-1 text-sm text-frost/80">
        A prize{prize ? ` of ${prize}` : ""} placed just for you at a safe public spot {status ? `${status.settings.minDistanceM}-${status.settings.maxDistanceM} m` : "a short walk"} away. Walk there within{" "}
        {status?.settings.timeLimitMin ?? 30} minutes and claim it. One a day, for {TOKEN_SYMBOL} holders{status?.settings.requireX ? " with a verified X account" : ""}.
      </p>
      {melted ? (
        <div className="mt-3">
          <Notice tone="warn">{MELTED}</Notice>
        </div>
      ) : null}
      {address === null ? (
        <div className="mt-3 space-y-2">
          {wallets.map((w) => (
            <Button key={w.name} tone="ghost" busy={connecting} onClick={() => void connectWallet(w)}>
              Connect {w.name}
            </Button>
          ))}
          {wallets.length === 0 ? <Notice>No Solana wallet found in this browser. Open this page in your wallet app&apos;s browser, or install Phantom or Solflare.</Notice> : null}
          {walletError ? <p className="text-sm text-gold-soft">{walletError}</p> : null}
        </div>
      ) : (
        <p className="mt-2 text-xs text-frost/65">Wallet: {shortAddress(address)}</p>
      )}
      {needX && xUrl !== null ? (
        <a href={xUrl} className="mt-3 flex min-h-12 items-center justify-center rounded-xl bg-white/5 px-5 font-semibold ring-1 ring-white/20 hover:bg-white/10">
          Verify with X
        </a>
      ) : null}
      <div className="mt-3">
        <Button tone="gold" onClick={() => void find()} busy={busy !== null} disabledReason={busy !== null ? null : blocked}>
          Find a sleigh drop near me
        </Button>
      </div>
      {busy ? <p className="mt-2 text-sm text-frost/85">{busy}</p> : null}
      {problem ? (
        <div className="mt-2">
          <Notice tone={problem.retry ? "warn" : "error"}>{problem.text}</Notice>
        </div>
      ) : null}
      <p className="mt-2 text-xs text-frost/60">
        We use your location to place the drop and follow your walk while this page is open.{" "}
        <Link href="/privacy" className="underline">
          What we keep
        </Link>
        .
      </p>
    </Card>
  );
}

/**
 * Before claiming: the post is drafted for them on X; once sent, one tap finds it on their account.
 * If X won't list their posts, they can paste the post's link instead.
 */
function TweetStep({spawnId, onDone}: {spawnId: string; onDone: (s: SleighSpawn) => void}) {
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [opened, setOpened] = useState(false);
  const [needLink, setNeedLink] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const text = `I'm out hunting a Christmas Coin sleigh drop 🛷🎄 $${TOKEN_SYMBOL}${TOKEN_MINT ? `\n\nCA: ${TOKEN_MINT}` : ""}\n\n${SITE_URL || "https://christmascoin.app"}`;
  const intent = `https://x.com/intent/post?text=${encodeURIComponent(text)}`;

  async function check(withLink: boolean) {
    setBusy(true);
    setProblem(null);
    try {
      const r = await postJson<{spawn: SleighSpawn}>(`/api/sleigh/${spawnId}/tweet`, withLink ? {url: url.trim()} : {});
      onDone(r.spawn);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/paste the link/i.test(msg)) setNeedLink(true);
      setProblem(msg);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-3 space-y-2 rounded-xl bg-white/5 p-3 ring-1 ring-gold/50">
      <p className="font-semibold">📣 Post about it on X to unlock your claim</p>
      <p className="text-sm text-frost/80">We&apos;ve written the post for you. Send it from the X account you signed in with, then come back and tap the check.</p>
      <pre className="rounded-lg bg-pine-deep/70 p-2.5 text-xs whitespace-pre-wrap text-frost/90 ring-1 ring-white/10">{text}</pre>
      <a
        href={intent}
        target="_blank"
        rel="noreferrer"
        onClick={() => setOpened(true)}
        className="inline-flex min-h-11 w-full items-center justify-center rounded-xl bg-snow px-4 font-semibold text-ink transition hover:bg-frost active:scale-[0.97]"
      >
        1. Post it on X
      </a>
      <Button tone="gold" busy={busy} onClick={() => void check(false)} disabledReason={null}>
        {opened ? "2. I've posted it: check" : "2. Check my post"}
      </Button>
      {needLink ? (
        <div className="space-y-2">
          <input
            className="w-full rounded-xl bg-white/10 px-3 py-2.5 text-snow ring-1 ring-white/20 outline-none focus:ring-gold"
            placeholder="Paste your post's link (x.com/you/status/…)"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            inputMode="url"
            autoComplete="off"
          />
          <Button tone="ghost" busy={busy} onClick={() => void check(true)} disabledReason={url.trim() === "" ? "Paste the link to your post." : null}>
            Check this link
          </Button>
        </div>
      ) : (
        <button type="button" className="text-xs text-frost/65 underline" onClick={() => setNeedLink(true)}>
          Or paste the post&apos;s link
        </button>
      )}
      {problem ? <Notice tone="error">{problem}</Notice> : null}
    </div>
  );
}
