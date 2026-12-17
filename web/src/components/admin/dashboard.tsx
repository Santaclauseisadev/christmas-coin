"use client";

import Link from "next/link";
import {useEffect, useState} from "react";
import {dropPhase, getJson, localTime, PHASE_TEXT, timeLeftText, type DropStats, type PublicDrop} from "@/components/drops/client";
import {Badge, Card, LinkButton, Notice} from "@/components/ui";
import {AdminGate} from "./admin-gate";

interface Row extends PublicDrop {
  stats: DropStats;
  claims24h: number;
  lastClaimAt: number | null;
}

export function Dashboard() {
  return <AdminGate>{() => <List />}</AdminGate>;
}

export function List() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const load = () =>
      getJson<{drops: Row[]}>("/api/drops/admin")
        .then((r) => {
          setRows(r.drops);
          setNow(Math.floor(Date.now() / 1000));
        })
        .catch((e: Error) => setProblem(e.message));
    void load();
    const t = setInterval(() => void load(), 30_000);
    return () => clearInterval(t);
  }, []);

  const held = (rows ?? []).reduce((n, r) => n + r.stats.held, 0);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="font-display text-3xl font-bold">Team drops</h1>
        <div className="flex gap-2">
          <LinkButton href="/admin/sleigh" tone="ghost">
            Sleigh drops
          </LinkButton>
          <LinkButton href="/admin/new">New drop</LinkButton>
        </div>
      </div>
      {held > 0 ? <Notice tone="warn">{held} claim{held === 1 ? "" : "s"} held for review. Open the drop to release or reject.</Notice> : null}
      {problem ? <Notice tone="error">{problem}</Notice> : null}
      {rows === null && problem === null ? <p className="text-frost/70">Loading…</p> : null}
      {rows !== null && rows.length === 0 ? <Notice>No drops yet. Make the first one.</Notice> : null}
      <ul className="grid gap-3 md:grid-cols-2">
        {(rows ?? []).map((d) => {
          const phase = d.status === "pending" ? null : dropPhase(d, now);
          return (
            <li key={d.id}>
              <Link href={`/admin/drops/${d.id}`} className="block rounded-2xl bg-pine/80 p-4 ring-1 ring-white/10 hover:ring-gold">
                <div className="flex items-start justify-between gap-2">
                  <span className="flex items-center gap-3">
                    {d.imageUrl ? <img src={d.imageUrl} alt="" className="h-10 w-10 shrink-0 rounded-full object-cover ring-2 ring-gold" /> : null}
                    <h2 className="text-lg font-semibold">
                      {d.title}
                      {d.place !== undefined && d.place > 0 ? <span className="text-sm font-normal text-frost/70"> · place {d.place + 1}</span> : null}
                    </h2>
                  </span>
                  <Badge tone={d.status === "closed" ? "grey" : phase === "open" ? "red" : "gold"}>{d.status === "closed" ? "Closed" : d.status === "pending" ? "Setting up" : PHASE_TEXT[phase!]}</Badge>
                </div>
                <p className="mt-1 text-sm text-frost/75">
                  {d.claimLimit - d.claimsLeft}/{d.claimLimit} claimed · {d.stats.paid} paid
                  {d.stats.held > 0 ? ` · ${d.stats.held} held` : ""} · {d.claims24h} in 24 h{d.prizes ? ` · ${d.prizes.length} prizes` : ""}
                </p>
                <p className="mt-1 text-xs text-frost/60">{now < d.expiresAt ? `Ends in ${timeLeftText(d.expiresAt - now)}` : `Ended ${localTime(d.expiresAt)}`}</p>
              </Link>
            </li>
          );
        })}
      </ul>
      <Card>
        <p className="text-sm text-frost/75">Drops are funded by the wallet that creates them. Only that wallet can end or close its drops; any admin can review claims, export, and show codes.</p>
      </Card>
    </div>
  );
}
