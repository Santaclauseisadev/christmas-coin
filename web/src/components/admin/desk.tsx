"use client";

import Link from "next/link";
import {useCallback, useEffect, useState, type ReactNode} from "react";
import {adminSignOut, getJson, postJson, shortAddress} from "@/components/drops/client";
import {Button, Card, Field, LinkButton, Notice} from "@/components/ui";
import {explorerAccount, TOKEN_SYMBOL} from "@/lib/public-config";
import {AdminGate} from "./admin-gate";
import {BrandKit, LaunchTweet} from "./brand-kit";
import {List} from "./dashboard";

interface DeskData {
  access: {via: "wallet"; wallet: string} | {via: "password"} | null;
  passwordSet: boolean;
  signedInWallet?: string | null;
  overview?: {
    liveDrops: number;
    claimsToday: Record<"queued" | "held" | "paid" | "rejected", number>;
    heldNow: number;
    queuedNow: number;
    paidClaims: number;
    holdersRewarded: number;
    solPaidLamports: string;
  };
  wallets?: {treasury: {address: string; lamports: number | null} | null; relayer: {address: string; lamports: number | null} | null; programPaused: boolean | null};
  rule?: {usd: number; coinMint: string | null; price: number | null; minimum: string | null};
  admins?: string[];
  sleigh?: {enabled: boolean; prizeLamports: string; todayLeft: number | null; todayClaimed: number | null};
}

const inputClass = "w-full rounded-xl bg-white/10 px-3 py-2.5 text-snow ring-1 ring-white/20 outline-none focus:ring-gold";
const LOW_RELAYER = 50_000_000;

const sol = (lamports: number | string | null | undefined) => (lamports === null || lamports === undefined ? "?" : `${(Number(lamports) / 1e9).toLocaleString("en-US", {maximumFractionDigits: 4})} SOL`);

function Tile({label, value, note, tone}: {label: string; value: ReactNode; note?: ReactNode; tone?: "warn"}) {
  return (
    <div className={`juice-lift rounded-2xl p-4 ring-1 backdrop-blur ${tone === "warn" ? "bg-gold/15 ring-gold/60" : "bg-pine/80 ring-white/10"}`}>
      <p className="text-xs font-semibold tracking-wider text-frost/65 uppercase">{label}</p>
      <p className="mt-1 font-display text-3xl font-bold text-gold">{value}</p>
      {note ? <p className="mt-1 text-xs text-frost/65">{note}</p> : null}
    </div>
  );
}

/** The admin desk: password or admin-wallet sign-in, then overview, drops and settings. */
export function Desk() {
  const [data, setData] = useState<DeskData | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const load = useCallback(
    () =>
      getJson<DeskData>("/api/desk").then(
        (d) => {
          setData(d);
          setProblem(null);
        },
        (e: Error) => setProblem(e.message),
      ),
    [],
  );
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 30_000);
    return () => clearInterval(t);
  }, [load]);

  if (data === null) return problem ? <Notice tone="error">{problem}</Notice> : <p className="text-frost/70">Opening the desk…</p>;
  if (data.access === null) return <SignIn data={data} onIn={load} />;

  async function signOut() {
    await postJson("/api/desk/logout").catch(() => null);
    if (data?.access?.via === "wallet") await adminSignOut().catch(() => null);
    await load();
  }

  const o = data.overview!;
  const w = data.wallets!;
  const relayerLow = w.relayer?.lamports !== null && w.relayer?.lamports !== undefined && w.relayer.lamports < LOW_RELAYER;
  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-3 font-display text-3xl font-bold sm:text-4xl">
            <span aria-hidden>🎄</span> Admin desk
          </h1>
          <p className="mt-1 text-sm text-frost/70">
            {data.access.via === "wallet" ? (
              <>
                Signed in with admin wallet <code>{shortAddress(data.access.wallet)}</code>
              </>
            ) : (
              "Opened with the desk password. Creating, ending or funding drops needs an admin wallet."
            )}
          </p>
        </div>
        <button type="button" onClick={() => void signOut()} className="text-sm text-gold underline">
          Sign out
        </button>
      </div>

      <section className="space-y-3">
        <h2 className="font-display text-2xl font-bold">Overview</h2>
        {o.heldNow > 0 ? <Notice tone="warn">{o.heldNow} claim{o.heldNow === 1 ? " is" : "s are"} held for review. Open the drop below to release or reject.</Notice> : null}
        {w.programPaused ? <Notice tone="error">The drops program is paused on chain: no claims are paid until the admin unpauses it.</Notice> : null}
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Tile label="Live drops" value={o.liveDrops} />
          <Tile label="Claims today" value={o.claimsToday.paid + o.claimsToday.queued + o.claimsToday.held} note={`${o.claimsToday.paid} paid · ${o.claimsToday.queued} waiting · ${o.claimsToday.held} held · ${o.claimsToday.rejected} rejected`} />
          <Tile label="Held for review" value={o.heldNow} note={`${o.queuedNow} waiting to be paid`} tone={o.heldNow > 0 ? "warn" : undefined} />
          <Tile label="Prizes paid" value={o.paidClaims} note={`${o.holdersRewarded} holders · ${sol(o.solPaidLamports)} in SOL prizes`} />
          <Tile
            label="Treasury"
            value={sol(w.treasury?.lamports)}
            note={
              w.treasury ? (
                <a href={explorerAccount(w.treasury.address)} target="_blank" rel="noreferrer" className="underline">
                  {shortAddress(w.treasury.address)}
                </a>
              ) : (
                "Not readable"
              )
            }
          />
          <Tile
            label="Relayer (pays fees)"
            value={sol(w.relayer?.lamports)}
            tone={relayerLow ? "warn" : undefined}
            note={
              w.relayer ? (
                <>
                  <a href={explorerAccount(w.relayer.address)} target="_blank" rel="noreferrer" className="underline">
                    {shortAddress(w.relayer.address)}
                  </a>
                  {relayerLow ? " · low: top it up so payouts keep going" : ""}
                </>
              ) : (
                "Not readable"
              )
            }
          />
          <Tile
            label="Sleigh drops"
            value={data.sleigh?.enabled ? "On" : "Off"}
            note={data.sleigh?.todayLeft === null || data.sleigh === undefined ? "No pot today" : `Today: ${data.sleigh.todayClaimed} found · ${data.sleigh.todayLeft} left`}
          />
          <Tile
            label="Holding rule"
            value={`$${data.rule?.usd ?? 20}`}
            note={data.rule?.price ? `≈ ${data.rule.minimum ? (Number(data.rule.minimum) / 1e6).toLocaleString("en-US", {maximumFractionDigits: 0}) : "?"} ${TOKEN_SYMBOL} at $${data.rule.price}` : "No price right now: claims wait"}
          />
        </div>
      </section>

      <section>
        <List />
      </section>

      <section className="space-y-3">
        <h2 className="font-display text-2xl font-bold">Sleigh and settings</h2>
        <div className="grid gap-4 lg:grid-cols-3">
          <Card className="space-y-2">
            <h3 className="text-lg font-semibold">🛷 Sleigh drops</h3>
            <p className="text-sm text-frost/80">Switch them on or off, change the prize, distance and time limit, and see today&apos;s pot. Funding pots needs an admin wallet.</p>
            <LinkButton href="/admin/sleigh" tone="ghost">
              Open sleigh settings
            </LinkButton>
          </Card>
          <Card className="space-y-2">
            <h3 className="text-lg font-semibold">👛 Admin wallets</h3>
            <p className="text-sm text-frost/80">These wallets can create, end and fund drops. The list lives in the site&apos;s settings (XMAS_ADMIN_WALLETS on Vercel), so the desk password can&apos;t change it.</p>
            <ul className="space-y-1 text-sm">
              {(data.admins ?? []).map((a) => (
                <li key={a}>
                  <a href={explorerAccount(a)} target="_blank" rel="noreferrer" className="font-mono text-gold underline">
                    {shortAddress(a)}
                  </a>
                </li>
              ))}
            </ul>
          </Card>
          <PasswordCard via={data.access.via} set={data.passwordSet} onDone={load} />
        </div>
        <p className="text-xs text-frost/55">
          Holders need ${data.rule?.usd ?? 20} worth of {TOKEN_SYMBOL} to claim (XMAS_MIN_HOLD_USD). See <Link href="/" className="underline">the public site</Link> for what holders see.
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="font-display text-2xl font-bold">Brand and launch</h2>
        <div className="grid gap-4 lg:grid-cols-[3fr_2fr]">
          <BrandKit />
          <LaunchTweet />
        </div>
      </section>
    </div>
  );
}

function SignIn({data, onIn}: {data: DeskData; onIn: () => void}) {
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [walletOpen, setWalletOpen] = useState(!data.passwordSet);

  async function submit() {
    setBusy(true);
    setProblem(null);
    try {
      await postJson("/api/desk/login", {password: pw});
      setPw("");
      onIn();
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-md space-y-4">
      <Card className="space-y-3">
        <h1 className="flex items-center gap-2 font-display text-2xl font-bold">
          <span aria-hidden>🎄</span> Admin desk
        </h1>
        {data.passwordSet ? (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <Field label="Desk password">
              <input className={inputClass} type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} />
            </Field>
            <Button type="submit" busy={busy} disabledReason={pw.length === 0 ? "Enter the password." : null}>
              Open the desk
            </Button>
          </form>
        ) : (
          <Notice>No desk password is set yet. Sign in with an admin wallet below, then set one on the desk.</Notice>
        )}
        {problem ? <Notice tone="error">{problem}</Notice> : null}
      </Card>
      {walletOpen ? (
        <AdminGate>{() => <Reload onMount={onIn} />}</AdminGate>
      ) : (
        <button type="button" className="block w-full text-center text-sm text-gold underline" onClick={() => setWalletOpen(true)}>
          Or sign in with an admin wallet
        </button>
      )}
    </div>
  );
}

function Reload({onMount}: {onMount: () => void}) {
  useEffect(() => onMount(), [onMount]);
  return <p className="text-frost/70">Opening the desk…</p>;
}

function PasswordCard({via, set, onDone}: {via: "wallet" | "password"; set: boolean; onDone: () => void}) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{tone: "ok" | "error"; text: string} | null>(null);
  const needCurrent = via === "password";
  const reason = next.length < 12 ? "Use at least 12 characters." : next !== again ? "The two new passwords don't match." : needCurrent && current === "" ? "Enter the current password." : null;

  async function save() {
    setBusy(true);
    setMsg(null);
    try {
      await postJson("/api/desk/password", {password: next, ...(needCurrent ? {current} : {})});
      setCurrent("");
      setNext("");
      setAgain("");
      setMsg({tone: "ok", text: "Saved. Anyone else on the desk with the old password is signed out."});
      onDone();
    } catch (e) {
      setMsg({tone: "error", text: e instanceof Error ? e.message : String(e)});
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="space-y-2">
      <h3 className="text-lg font-semibold">🔑 Desk password</h3>
      <p className="text-sm text-frost/80">{set ? "Change the password the team uses to open this desk." : "Set a password so the team can open this desk without a wallet."}</p>
      <form
        className="space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        {needCurrent ? (
          <Field label="Current password">
            <input className={inputClass} type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
          </Field>
        ) : null}
        <Field label="New password" hint="At least 12 characters. A short sentence works well.">
          <input className={inputClass} type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
        </Field>
        <Field label="New password again">
          <input className={inputClass} type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
        </Field>
        <Button type="submit" tone="gold" busy={busy} disabledReason={next === "" ? null : reason}>
          {set ? "Change password" : "Set password"}
        </Button>
      </form>
      {msg ? <Notice tone={msg.tone}>{msg.text}</Notice> : null}
    </Card>
  );
}
