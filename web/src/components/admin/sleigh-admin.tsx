"use client";

/**
 * /admin/sleigh: the sleigh drops switch and rules, today's and upcoming daily pots, funding new
 * pots (one `create_sol_drop` per day, signed by this wallet), and the live sleigh drops on a map.
 */
import Link from "next/link";
import {useCallback, useEffect, useMemo, useState} from "react";
import {getJson, localTime, postJson, shortAddress} from "@/components/drops/client";
import {DropsMap} from "@/components/drops/drops-map";
import {Badge, Button, Card, Field, inputClass, Notice} from "@/components/ui";
import {signAndSend, useWallet, waitForTx} from "@/components/wallet";
import {TOKEN_SYMBOL} from "@/lib/public-config";
import {AdminGate} from "./admin-gate";

interface Settings {
  enabled: boolean;
  prizeLamports: string;
  prizeUsd?: number;
  minDistanceM: number;
  maxDistanceM: number;
  timeLimitMin: number;
  claimRadiusM: number;
  requireX: boolean;
  requireTweet?: boolean;
  maxSpeedKmh: number;
}

interface Pot {
  id: string;
  groupId: string;
  title: string;
  status: string;
  opensAt: number;
  expiresAt: number;
  prizeLamports: string;
  claimLimit: number;
  claimed: number;
  reserved: number;
  left: number;
}

interface Overview {
  settings: Settings;
  pots: Pot[];
  spawns: {lat: number; lng: number; expiresAt: number}[];
  now: number;
  solUsd?: number | null;
}

interface PreparedPots {
  pots: {day: string; groupId: string; id: string; claimLimit: number; lamports: string}[];
  transactions: {transaction: string; dropIds: string[]}[];
  lamportsNeeded: string;
  notes: string[];
}

const sol = (lamports: string | number | bigint) => `${(Number(lamports) / 1e9).toLocaleString("en-US", {maximumFractionDigits: 6})} SOL`;
const today = () => new Date().toISOString().slice(0, 10);

/** "0.005" as lamports; null if not a positive amount with at most 9 decimals. */
function lamportsOf(text: string): bigint | null {
  const m = /^(\d{1,7})(?:\.(\d{1,9}))?$/.exec(text.trim());
  if (m === null) return null;
  const v = BigInt(m[1]!) * 1_000_000_000n + BigInt((m[2] ?? "").padEnd(9, "0") || "0");
  return v > 0n ? v : null;
}

export function SleighAdmin() {
  return <AdminGate allowDesk>{(wallet) => <Panel wallet={wallet} />}</AdminGate>;
}

function Panel({wallet}: {wallet: string}) {
  const [data, setData] = useState<Overview | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const load = useCallback(() => {
    getJson<Overview>("/api/sleigh/admin")
      .then((r) => {
        setData(r);
        setProblem(null);
      })
      .catch((e: Error) => setProblem(e.message));
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, [load]);

  if (data === null) return problem ? <Notice tone="error">{problem}</Notice> : <p className="text-frost/70">Loading sleigh drops…</p>;
  const now = data.now;
  const current = data.pots.find((p) => p.opensAt <= now && now < p.expiresAt && p.status !== "pending") ?? null;
  const upcoming = data.pots.filter((p) => p !== current && p.expiresAt > now);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="font-display text-3xl font-bold">
          <span aria-hidden>🛷 </span>Sleigh drops
        </h1>
        <Link href="/admin" className="text-gold underline">
          Back to team drops
        </Link>
      </div>
      {problem ? <Notice tone="error">{problem}</Notice> : null}
      <PauseBar settings={data.settings} onSaved={load} />
      <Card>
        <h2 className="font-semibold">Today&apos;s pot</h2>
        {current === null ? (
          <p className="mt-1 text-sm text-frost/80">No pot is live today, so nobody can find a sleigh drop. Fund one below.</p>
        ) : (
          <PotLine pot={current} />
        )}
      </Card>
      <Card>
        <h2 className="font-semibold">Upcoming pots</h2>
        {upcoming.length === 0 ? <p className="mt-1 text-sm text-frost/80">None yet.</p> : upcoming.map((p) => <PotLine key={p.id} pot={p} />)}
      </Card>
      <FundPots wallet={wallet} settings={data.settings} solUsd={data.solUsd ?? null} onDone={load} />
      <Card>
        <h2 className="font-semibold">Live sleigh drops ({data.spawns.length})</h2>
        <p className="mt-1 text-xs text-frost/65">Spots rounded to about 100 m.</p>
        <div className="mt-2">
          <DropsMap points={[]} heat={data.spawns} className="h-72" label="Live sleigh drops" />
        </div>
      </Card>
      <SettingsForm settings={data.settings} solUsd={data.solUsd ?? null} onSaved={load} />
    </div>
  );
}

function PotLine({pot}: {pot: Pot}) {
  return (
    <div className="mt-2 rounded-lg bg-white/5 p-3 text-sm ring-1 ring-white/10">
      <div className="flex items-center justify-between gap-2">
        <Link href={`/admin/drops/${pot.id}`} className="font-semibold text-gold underline">
          {pot.title}
        </Link>
        <Badge tone={pot.status === "active" ? "red" : pot.status === "paused" ? "gold" : "grey"}>{pot.status}</Badge>
      </div>
      <p className="mt-1 text-frost/80">
        Funded {pot.claimLimit} × {sol(pot.prizeLamports)} ({sol(BigInt(pot.prizeLamports) * BigInt(pot.claimLimit))}) · claimed {pot.claimed} · reserved by live sleigh drops {pot.reserved} · left {pot.left}
      </p>
      <p className="text-xs text-frost/60">
        {localTime(pot.opensAt)} to {localTime(pot.expiresAt)}
      </p>
    </div>
  );
}

function PauseBar({settings, onSaved}: {settings: Settings; onSaved: () => void}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  async function toggle() {
    setBusy(true);
    setProblem(null);
    try {
      await postJson("/api/sleigh/admin", {settings: {...settings, enabled: !settings.enabled}});
      onSaved();
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card className={settings.enabled ? "ring-1 ring-gold" : ""}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="font-semibold">{settings.enabled ? "Sleigh drops are ON" : "Sleigh drops are paused"}</p>
        <Button tone={settings.enabled ? "danger" : "gold"} busy={busy} onClick={() => void toggle()} className="sm:w-48">
          {settings.enabled ? "Pause" : "Switch on"}
        </Button>
      </div>
      <p className="mt-1 text-xs text-frost/65">Pausing stops new sleigh drops; ones already out can still be claimed. To stop a pot paying entirely, pause it on chain from its page.</p>
      {problem ? <Notice tone="error">{problem}</Notice> : null}
    </Card>
  );
}

function SettingsForm({settings, solUsd, onSaved}: {settings: Settings; solUsd: number | null; onSaved: () => void}) {
  const [prize, setPrize] = useState(() => String(settings.prizeUsd ?? 5));
  const [minD, setMinD] = useState(String(settings.minDistanceM));
  const [maxD, setMaxD] = useState(String(settings.maxDistanceM));
  const [mins, setMins] = useState(String(settings.timeLimitMin));
  const [radius, setRadius] = useState(String(settings.claimRadiusM));
  const [requireX, setRequireX] = useState(settings.requireX);
  const [requireTweet, setRequireTweet] = useState(settings.requireTweet !== false);
  const [speed, setSpeed] = useState(String(settings.maxSpeedKmh));
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{text: string; ok: boolean} | null>(null);
  async function save() {
    const usd = Number(prize);
    if (!Number.isFinite(usd) || usd < 5 || usd > 20) return setNote({text: "The prize must be $5 to $20 per claim.", ok: false});
    setBusy(true);
    setNote(null);
    try {
      await postJson("/api/sleigh/admin", {
        settings: {enabled: settings.enabled, prizeLamports: settings.prizeLamports, prizeUsd: Math.round(usd * 100) / 100, minDistanceM: Number(minD), maxDistanceM: Number(maxD), timeLimitMin: Number(mins), claimRadiusM: Number(radius), requireX, requireTweet, maxSpeedKmh: Number(speed)},
      });
      setNote({text: "Saved.", ok: true});
      onSaved();
    } catch (e) {
      setNote({text: e instanceof Error ? e.message : String(e), ok: false});
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card>
      <h2 className="font-semibold">Settings</h2>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <Field
          label="Prize per claim (US$, 5 to 20)"
          hint={solUsd && Number(prize) > 0 ? `About ${(Number(prize) / solUsd).toFixed(4)} SOL at today's price. Paid in SOL; set for pots funded from now on.` : "Paid in SOL at the price when a pot is funded."}
        >
          <input className={inputClass} inputMode="decimal" value={prize} onChange={(e) => setPrize(e.target.value)} />
        </Field>
        <Field label="Time limit (minutes)">
          <input className={inputClass} inputMode="numeric" value={mins} onChange={(e) => setMins(e.target.value)} />
        </Field>
        <Field label="Nearest spot (m)">
          <input className={inputClass} inputMode="numeric" value={minD} onChange={(e) => setMinD(e.target.value)} />
        </Field>
        <Field label="Farthest spot (m)">
          <input className={inputClass} inputMode="numeric" value={maxD} onChange={(e) => setMaxD(e.target.value)} />
        </Field>
        <Field label="Claim radius at the spot (m)">
          <input className={inputClass} inputMode="numeric" value={radius} onChange={(e) => setRadius(e.target.value)} />
        </Field>
        <Field label="Max walking speed (km/h)">
          <input className={inputClass} inputMode="numeric" value={speed} onChange={(e) => setSpeed(e.target.value)} />
        </Field>
      </div>
      <label className="mt-3 flex items-center gap-2 text-sm">
        <input type="checkbox" checked={requireX} onChange={(e) => setRequireX(e.target.checked)} className="accent-[#d9a93a]" />
        Require a verified X account
      </label>
      <label className="mt-2 flex items-center gap-2 text-sm">
        <input type="checkbox" checked={requireTweet} onChange={(e) => setRequireTweet(e.target.checked)} className="accent-[#d9a93a]" />
        Require a post on X with ${TOKEN_SYMBOL} or the contract address before claiming
      </label>
      <div className="mt-3">
        <Button busy={busy} onClick={() => void save()}>
          Save settings
        </Button>
      </div>
      {note ? <Notice tone={note.ok ? "ok" : "error"}>{note.text}</Notice> : null}
    </Card>
  );
}

function FundPots({wallet, settings, solUsd, onDone}: {wallet: string; settings: Settings; solUsd: number | null; onDone: () => void}) {
  const {account} = useWallet();
  const [start, setStart] = useState(today);
  const [days, setDays] = useState("7");
  const [perDay, setPerDay] = useState("");
  // The $20 floor (price.ts) is applied at every claim; the pot only stores the smallest holding.
  const hold = "1";
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [pending, setPending] = useState<string[]>([]);

  const budget = lamportsOf(perDay);
  const prizeUsd = settings.prizeUsd ?? 5;
  const prize = solUsd ? BigInt(Math.ceil((prizeUsd / solUsd) * 1e9)) : BigInt(settings.prizeLamports);
  const claims = budget === null ? 0 : Number(budget / prize);
  const blocked = useMemo(() => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) return "Pick the first day.";
    const n = Number(days);
    if (!Number.isInteger(n) || n < 1 || n > 31) return "Fund 1 to 31 days at a time.";
    if (budget === null) return "Give the SOL per day.";
    if (solUsd === null) return "SOL's price couldn't be read, so the dollar prize can't be worked out. Reload in a minute.";
    if (claims < 1) return `That doesn't cover one prize of $${prizeUsd} (${sol(prize.toString())}).`;
    if (wallet === "") return "Funding pots needs an admin wallet. Sign in with one from the desk.";
    if (account === null) return "Connect the admin wallet in this browser to sign.";
    if (account.address !== wallet) return `Switch your wallet to ${shortAddress(wallet)} (the one you signed in with).`;
    return null;
  }, [start, days, budget, claims, hold, account, wallet, solUsd, prize, prizeUsd]);

  async function confirmAll(groups: string[]): Promise<string[]> {
    const left: string[] = [];
    for (const groupId of groups) {
      const c = await postJson<{drops: {id: string; status: string}[]}>("/api/drops/confirm", {groupId}).catch(() => null);
      if (c === null || !c.drops.every((d) => d.status === "active")) left.push(groupId);
    }
    return left;
  }

  async function sendAll(transactions: {transaction: string}[]) {
    for (const [i, t] of transactions.entries()) {
      setBusy(`Approve transaction ${i + 1} of ${transactions.length} in your wallet…`);
      const sig = await signAndSend(t.transaction);
      setBusy("Waiting for Solana to confirm…");
      if ((await waitForTx(sig)) === "failed") throw new Error("A transaction failed on chain. The pots before it are funded; press Retry for the rest.");
    }
  }

  async function fund() {
    setProblem(null);
    setDone(null);
    try {
      setBusy("Building the transactions…");
      const p = await postJson<PreparedPots>("/api/sleigh/admin/pots", {startDate: start, days: Number(days), solPerDay: perDay.trim(), holdMinimum: hold.trim()});
      const groups = p.pots.map((x) => x.groupId);
      setPending(groups);
      await sendAll(p.transactions);
      setBusy("Checking the pots on chain…");
      const left = await confirmAll(groups);
      setPending(left);
      if (left.length > 0) throw new Error(`${left.length} pot${left.length === 1 ? "" : "s"} didn't show up on chain yet. Press Retry in a moment.`);
      setDone(`Funded ${p.pots.length} pot${p.pots.length === 1 ? "" : "s"}. ${p.notes.join(" ")}`);
      onDone();
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  /** Pots that didn't land: rebuilt with the same ids (the ordinary drop rebuild), then sent. */
  async function retry() {
    setProblem(null);
    try {
      const left = await confirmAll(pending);
      for (const groupId of left) {
        setBusy("Rebuilding the transactions…");
        const p = await postJson<{transactions: {transaction: string}[]}>("/api/drops/create", {groupId});
        await sendAll(p.transactions);
      }
      const still = await confirmAll(left);
      setPending(still);
      if (still.length > 0) throw new Error("Some pots still haven't landed. If this keeps happening, fund those days again after 15 minutes.");
      setDone("Every pot is funded.");
      onDone();
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card>
      <h2 className="font-semibold">Fund pots</h2>
      <p className="mt-1 text-sm text-frost/75">
        One pot per day (00:00 to 24:00 UTC). Each is a SOL drop paying ${prizeUsd} ({sol(prize.toString())} at today's price) per sleigh drop, one per wallet per day, for {TOKEN_SYMBOL} holders. Unclaimed SOL comes back when you close a pot after its day.
      </p>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <Field label="First day (UTC)">
          <input type="date" className={inputClass} value={start} onChange={(e) => setStart(e.target.value)} />
        </Field>
        <Field label="Number of days">
          <input className={inputClass} inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} />
        </Field>
        <Field label="SOL per day" hint={budget !== null && claims >= 1 ? `Pays up to ${claims} people a day (about $${solUsd ? (claims * prizeUsd).toFixed(0) : "?"})` : undefined}>
          <input className={inputClass} inputMode="decimal" placeholder="e.g. 0.5" value={perDay} onChange={(e) => setPerDay(e.target.value)} />
        </Field>
        <div className="rounded-xl bg-white/5 p-3 text-sm ring-1 ring-white/15">
          <p className="text-frost/70">{TOKEN_SYMBOL} a wallet must hold</p>
          <p className="mt-0.5 font-semibold text-gold">$20 worth, at the price when it claims</p>
        </div>
      </div>
      <div className="mt-3 flex flex-col gap-2 sm:flex-row">
        <Button tone="gold" busy={busy !== null} disabledReason={busy !== null ? null : blocked} onClick={() => void fund()} className="sm:flex-1">
          Fund {Number(days) > 1 ? `${days} pots` : "the pot"}
        </Button>
        {pending.length > 0 && busy === null ? (
          <Button tone="ghost" onClick={() => void retry()} className="sm:flex-1">
            Retry
          </Button>
        ) : null}
      </div>
      {busy ? <p className="mt-2 text-sm text-frost/85">{busy}</p> : null}
      {problem ? <Notice tone="error">{problem}</Notice> : null}
      {done ? <Notice tone="ok">{done}</Notice> : null}
    </Card>
  );
}
