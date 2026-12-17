"use client";

import Link from "next/link";
import {useCallback, useEffect, useMemo, useState} from "react";
import {linkedWallet, startSignTransactions, takeLinkReturn} from "@/components/deeplink";
import {dropPhase, getJson, localTime, perClaimText, PHASE_TEXT, postJson, shortAddress, timeLeftText, displayAmount, isNftDrop, prizeText, type DropConditions, type DropStats, type PublicDrop, type TokenInfo} from "@/components/drops/client";
import {DropsMap} from "@/components/drops/drops-map";
import {Badge, Button, Card, Notice} from "@/components/ui";
import {sendSigned, signAndSend, waitForTx, walletNow} from "@/components/wallet";
import {explorerAccount, explorerTx} from "@/lib/public-config";
import {AdminGate} from "./admin-gate";

interface Manage {
  drop: PublicDrop;
  tier: string;
  codesIssued: number | null;
  claims: {
    counts: Record<"queued" | "held" | "paid" | "rejected", number>;
    points: {lat: number; lng: number; status: string}[];
    held: {id: string; wallet: string; createdAt: number; reason: string | null}[];
    recent: {id: string; wallet: string; status: string; createdAt: number; paidSig: string | null}[];
  };
  stats: DropStats;
  perHour: {hour: number; count: number}[];
  vaultLeft: string | null;
  /** With several prizes: what each one still holds, in `drop.prizes` order. */
  prizeLeft?: (string | null)[];
  places: {id: string; place: number; lat: number; lng: number}[];
  conditions: DropConditions | null;
  nft: {name: string; image: string; collection: string} | null;
  fundedByYou: boolean;
}

/** The payout review's reasons for holding a claim, in plain words. */
function heldWhy(reason: string | null): string {
  if (reason === null) return "Held for review";
  if (/network/i.test(reason)) return "Many claims from one network";
  if (/10 minutes|burst/i.test(reason)) return "A burst of claims in a few minutes";
  if (/funded/i.test(reason)) return "Several claiming wallets funded by the same wallet";
  if (/payout failed/i.test(reason)) return "The payout kept failing; release to try again";
  return reason.replace(/^review: /, "");
}

export function ManageDrop({id}: {id: string}) {
  return <AdminGate allowDesk>{() => <Manager id={id} />}</AdminGate>;
}

function Manager({id}: {id: string}) {
  const [m, setM] = useState<Manage | null>(null);
  const [token, setToken] = useState<TokenInfo | null>(null);
  const [tokens, setTokens] = useState<Record<string, TokenInfo>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));

  const load = useCallback(
    () =>
      getJson<Manage>(`/api/drops/${id}/manage`)
        .then((r) => {
          setM(r);
          setProblem(null);
          setNow(Math.floor(Date.now() / 1000));
        })
        .catch((e: Error) => setProblem(e.message)),
    [id],
  );
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 30_000);
    return () => clearInterval(t);
  }, [load]);
  useEffect(() => {
    if (m === null || token !== null) return;
    const mints = [...new Set([m.drop.mint, ...(m.drop.prizes ?? []).map((p) => p.mint)])];
    const nft = new Set([...(m.drop.prizes ?? []), m.drop].filter(isNftDrop).map((p) => p.mint));
    for (const mint of mints) {
      if (nft.has(mint)) continue;
      getJson<{token: TokenInfo}>(`/api/drops/token?mint=${mint}`).then(
        (r) => {
          setTokens((t) => ({...t, [mint]: r.token}));
          if (mint === m.drop.mint) setToken(r.token);
        },
        () => undefined,
      );
    }
  }, [m, token]);

  // Back from a wallet app that signed by deeplink: send what it signed, then re-read the chain.
  useEffect(() => {
    const back = takeLinkReturn();
    if (back?.kind === "error" && back.carry.manage === id) setProblem(back.message);
    if (back?.kind !== "signedTxs" || back.carry.manage !== id) return;
    const after = back.carry.after;
    void (async () => {
      setBusy("Sending…");
      try {
        for (const tx of back.transactions) {
          if ((await waitForTx(await sendSigned(tx))) === "failed") throw new Error("The transaction failed on chain. Nothing changed.");
        }
        await postJson(`/api/drops/${id}/sync`).catch(() => undefined);
        if (after) setNote(after);
        await load();
      } catch (e) {
        setProblem((e as Error).message);
      } finally {
        setBusy(null);
      }
    })();
    // Once per page load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const heat = useMemo(() => (m?.claims.points ?? []).map((p) => ({lat: p.lat, lng: p.lng})), [m]);
  const points = useMemo(() => (m === null ? [] : [{id: m.drop.id, lat: m.drop.lat, lng: m.drop.lng, radiusM: m.drop.radiusM, title: m.drop.title, image: m.drop.imageUrl ?? null}]), [m]);

  async function act(label: string, path: string, body: unknown, after?: string) {
    setBusy(label);
    setProblem(null);
    setNote(null);
    try {
      const r = await postJson<{transaction?: string | null}>(path, body);
      if (r.transaction && walletNow().account === null && linkedWallet() !== null) {
        startSignTransactions([r.transaction], window.location.pathname, {manage: id, ...(after ? {after} : {})});
        return;
      }
      if (r.transaction) {
        if ((await waitForTx(await signAndSend(r.transaction))) === "failed") throw new Error("The transaction failed on chain. Nothing changed.");
        await postJson(`/api/drops/${id}/sync`).catch(() => undefined);
      }
      if (after) setNote(after);
      await load();
    } catch (e) {
      setProblem(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  if (m === null) return problem ? <Notice tone="error">{problem}</Notice> : <p className="text-frost/70">Loading…</p>;
  const d = m.drop;
  const phase = dropPhase(d, now);
  const live = d.status === "active" || d.status === "paused";
  const ended = d.status !== "closed" && (now >= d.expiresAt || d.claimsLeft <= 0);
  const notFunder = m.fundedByYou ? null : `Only the funding wallet (${shortAddress(d.creator)}) can sign this. Sign in with it.`;
  const leftOf = (raw: string | null | undefined, p: {mint: string; tokenProgram: string}) => {
    if (raw == null) return "…";
    if (isNftDrop(p)) return `${raw} NFTs to mint`;
    const t = tokens[p.mint];
    return t === undefined ? "…" : `${displayAmount(raw, t)} ${t.symbol ?? ""}`;
  };
  const left = d.prizes && m.prizeLeft ? d.prizes.map((p, i) => leftOf(m.prizeLeft![i], p)).join(", ") : leftOf(m.vaultLeft, d);
  const c = m.conditions;

  return (
    <div className="space-y-4">
      <Card>
        <div className="flex flex-wrap items-start justify-between gap-3">
          {d.imageUrl ? <img src={d.imageUrl} alt="" className="h-16 w-16 rounded-full object-cover ring-2 ring-gold" /> : null}
          <div className="flex-1">
            <h1 className="font-display text-3xl font-bold">{d.title}</h1>
            <p className="mt-1 text-sm text-frost/70">
              Drop {d.id} · <a href={explorerAccount(d.pubkey)} target="_blank" rel="noreferrer" className="underline">on chain</a> · {m.tier === "event" ? "crowd event review" : "standard review"}
            </p>
          </div>
          <Badge tone={phase === "open" ? "red" : "grey"}>{d.status === "closed" ? "Closed" : PHASE_TEXT[phase]}</Badge>
        </div>
        <dl className="mt-4 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
          <Stat k={d.prizes ? "Prizes (one per claim)" : "Per claim"} v={d.prizes || isNftDrop(d) ? prizeText(d, tokens) : perClaimText(d, token)} />
          <Stat k="Claimed" v={`${d.claimLimit - d.claimsLeft} / ${d.claimLimit}`} />
          <Stat k="Paid" v={String(m.stats.paid)} />
          <Stat k="Waiting" v={`${m.stats.queued} queued, ${m.stats.held} held`} />
          <Stat k="Opens" v={localTime(d.opensAt)} />
          <Stat k="Ends" v={now < d.expiresAt ? `${localTime(d.expiresAt)} (in ${timeLeftText(d.expiresAt - now)})` : localTime(d.expiresAt)} />
          <Stat k="Left in the drop" v={left} />
          {m.stats.xVerified ? <Stat k="With verified X" v={String(m.stats.xVerified)} /> : null}
          <Stat k="Who can claim" v={c === null ? "Holders who are there" : [c.hold ? `holders (${c.hold.mode === "snapshot" ? "at go-live" : "when claiming"})` : null, c.xOnly ? "verified X only" : null, c.allowlist ? "allowlist" : null].filter(Boolean).join(", ")} />
          <Stat k="Code" v={d.type === "location_only" ? "None (location only)" : d.codeKind === "rotating" ? "Rotating screen" : `Single-use (${m.codesIssued ?? 0} made)`} />
        </dl>
      </Card>

      {m.places.length > 1 ? (
        <Card>
          <p className="text-sm text-frost/80">
            This drop has {m.places.length} places{d.allowXMulti ? " (verified X accounts may collect every one)" : ""}:
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {m.places.map((p) => (
              <Link key={p.id} href={`/admin/drops/${p.id}`} className={`rounded-full px-3 py-1 text-xs ring-1 ${p.id === d.id ? "bg-gold text-pine-deep ring-gold" : "ring-white/20"}`}>
                Place {p.place + 1}
              </Link>
            ))}
          </div>
        </Card>
      ) : null}
      {m.nft ? (
        <Notice>
          NFT prize: &ldquo;{m.nft.name} #n&rdquo;, collection{" "}
          <a href={explorerAccount(m.nft.collection)} target="_blank" rel="noreferrer" className="underline">
            {shortAddress(m.nft.collection)}
          </a>
          .
        </Notice>
      ) : null}

      <DropsMap points={points} heat={heat} start={{lat: d.lat, lng: d.lng, zoom: 15}} className="h-72" label="Claims around this drop" />

      <Card className="space-y-3">
        <h2 className="text-lg font-semibold">Actions</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          {d.codeKind === "rotating" ? (
            <Link href={`/admin/drops/${d.id}/screen`} className="flex min-h-12 items-center justify-center rounded-xl bg-gold px-4 font-semibold text-pine-deep hover:bg-gold-soft">
              Open the code screen
            </Link>
          ) : null}
          {d.codeKind === "single_use" ? (
            <Link href={`/admin/drops/${d.id}/codes`} className="flex min-h-12 items-center justify-center rounded-xl bg-gold px-4 font-semibold text-pine-deep hover:bg-gold-soft">
              Print code sheets
            </Link>
          ) : null}
          <a href={`/api/drops/${d.id}/export`} className="flex min-h-12 items-center justify-center rounded-xl bg-white/5 px-4 font-semibold ring-1 ring-white/20 hover:bg-white/10">
            Export claimers (CSV)
          </a>
          <Link href={`/d/${d.id}`} className="flex min-h-12 items-center justify-center rounded-xl bg-white/5 px-4 font-semibold ring-1 ring-white/20 hover:bg-white/10">
            Open the public claim page
          </Link>
          <Button
            tone="ghost"
            busy={busy === "pause"}
            disabledReason={!live ? "Only a live drop can be paused." : null}
            onClick={() => void act("pause", `/api/drops/${d.id}/pause`, {paused: d.status !== "paused"}, d.status === "paused" ? "Claims are open again." : "Claims are paused. Queued claims still pay.")}
          >
            {d.status === "paused" ? "Resume claims" : "Pause claims"}
          </Button>
          <Button
            tone="danger"
            busy={busy === "end"}
            disabledReason={!live ? "This drop isn't live." : d.expiresAt <= now + 3_600 ? "It already ends within the hour." : notFunder}
            onClick={() => {
              if (confirm("End this drop early? It will stop in an hour; queued claims are still paid.")) void act("end", `/api/drops/${d.id}/end`, {}, "The drop now ends within the hour. Close it after that to get back what's left.");
            }}
          >
            End early
          </Button>
          <Button
            tone="danger"
            busy={busy === "close"}
            disabledReason={d.status === "closed" ? "Already closed." : !ended ? "Close a drop once it has ended or every claim is paid. End it early first." : m.stats.queued > 0 ? "Wait for queued claims to be paid first." : notFunder}
            onClick={() => {
              if (confirm("Close this drop and return what's left to the funding wallet?")) void act("close", `/api/drops/${d.id}/close`, {}, "Closed. What was left is back in the funding wallet.");
            }}
          >
            Close and take back what&apos;s left
          </Button>
        </div>
        {busy !== null ? <p className="text-sm text-frost/80">Working… approve in your wallet if asked.</p> : null}
        {note ? <Notice tone="ok">{note}</Notice> : null}
        {problem ? <Notice tone="error">{problem}</Notice> : null}
      </Card>

      <Card>
        <h2 className="text-lg font-semibold">Held claims ({m.claims.held.length})</h2>
        <p className="mt-1 text-sm text-frost/70">The payout review holds claims that look coordinated. Release pays them; reject ends them.</p>
        {m.claims.held.length === 0 ? <p className="mt-3 text-sm text-frost/60">Nothing to review.</p> : null}
        <ul className="mt-3 space-y-2">
          {m.claims.held.map((c) => (
            <li key={c.id} className="rounded-xl bg-white/5 p-3 ring-1 ring-white/10">
              <p className="text-sm">
                <a href={explorerAccount(c.wallet)} target="_blank" rel="noreferrer" className="underline">
                  {shortAddress(c.wallet)}
                </a>{" "}
                · {localTime(c.createdAt)}
              </p>
              <p className="text-sm text-gold-soft">{heldWhy(c.reason)}</p>
              <div className="mt-2 grid grid-cols-2 gap-2">
                <Button tone="gold" busy={busy === `r${c.id}`} onClick={() => void act(`r${c.id}`, `/api/drops/${d.id}/review`, {claimId: c.id, action: "release"})}>
                  Release
                </Button>
                <Button tone="danger" busy={busy === `x${c.id}`} onClick={() => void act(`x${c.id}`, `/api/drops/${d.id}/review`, {claimId: c.id, action: "reject"})}>
                  Reject
                </Button>
              </div>
            </li>
          ))}
        </ul>
      </Card>

      <Card>
        <h2 className="text-lg font-semibold">Latest claims</h2>
        {m.claims.recent.length === 0 ? <p className="mt-2 text-sm text-frost/60">No claims yet.</p> : null}
        <ul className="mt-2 divide-y divide-white/10 text-sm">
          {m.claims.recent.map((c) => (
            <li key={c.id} className="flex items-center justify-between gap-2 py-2">
              <span>
                <code>{shortAddress(c.wallet)}</code> · {localTime(c.createdAt)}
              </span>
              {c.paidSig ? (
                <a href={explorerTx(c.paidSig)} target="_blank" rel="noreferrer" className="text-gold underline">
                  paid
                </a>
              ) : (
                <span className="text-frost/70">{c.status}</span>
              )}
            </li>
          ))}
        </ul>
        {m.perHour.length > 0 ? <p className="mt-3 text-xs text-frost/60">Busiest hour: {Math.max(...m.perHour.map((h) => h.count))} claims.</p> : null}
      </Card>
    </div>
  );
}

function Stat({k, v}: {k: string; v: string}) {
  return (
    <div>
      <dt className="text-frost/60">{k}</dt>
      <dd className="font-semibold">{v}</dd>
    </div>
  );
}
