"use client";

import Link from "next/link";
import {useEffect, useMemo, useState} from "react";
import {Badge, Button, Notice} from "@/components/ui";
import {distanceM, distanceText, dropPhase, getJson, localTime, PHASE_TEXT, prizeText, timeLeftText, whereAmI, type PublicDrop, type TokenInfo} from "./client";
import {DropsMap, type FlyTarget} from "./drops-map";
import {SleighFinder, type SleighSpawn} from "./sleigh-finder";

const NEAR_M = 25_000;

/** The public map: a turning globe of every live drop, the list under it, and "near me". */
export function DropsExplorer() {
  const [drops, setDrops] = useState<PublicDrop[] | null>(null);
  const [tokens, setTokens] = useState<Record<string, TokenInfo>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [me, setMe] = useState<{lat: number; lng: number} | null>(null);
  const [nearOnly, setNearOnly] = useState(false);
  const [locating, setLocating] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [fly, setFly] = useState<FlyTarget | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [sleigh, setSleigh] = useState<SleighSpawn | null>(null);
  const [walker, setWalker] = useState<{lat: number; lng: number} | null>(null);
  const sleighPin = useMemo(() => (sleigh === null ? null : {lat: sleigh.lat, lng: sleigh.lng, radiusM: sleigh.radiusM}), [sleigh]);

  // From the home page's city list: /drops?at=lat,lng flies to that city.
  useEffect(() => {
    const at = new URLSearchParams(window.location.search).get("at")?.split(",").map(Number);
    if (at?.length === 2 && at.every(Number.isFinite) && Math.abs(at[0]!) <= 90 && Math.abs(at[1]!) <= 180) setFly({lat: at[0]!, lng: at[1]!, zoom: 11, key: Date.now()});
  }, []);

  useEffect(() => {
    const load = () =>
      getJson<{drops: PublicDrop[]; tokens: Record<string, TokenInfo>}>("/api/drops")
        .then((r) => {
          setDrops(r.drops);
          setTokens(r.tokens);
          setProblem(null);
        })
        .catch((e: Error) => setProblem(e.message));
    void load();
    const t = setInterval(() => {
      setNow(Math.floor(Date.now() / 1000));
      void load();
    }, 60_000);
    return () => clearInterval(t);
  }, []);

  const list = useMemo(() => {
    const all = (drops ?? []).map((d) => ({d, m: me === null ? null : distanceM(me, d)}));
    if (me === null) return all.sort((a, b) => a.d.expiresAt - b.d.expiresAt);
    const sorted = all.sort((a, b) => a.m! - b.m!);
    return nearOnly ? sorted.filter((x) => x.m! <= NEAR_M) : sorted;
  }, [drops, me, nearOnly]);

  const points = useMemo(() => (drops ?? []).map((d) => ({id: d.id, lat: d.lat, lng: d.lng, radiusM: d.radiusM, title: d.title, dim: dropPhase(d, now) !== "open", image: d.imageUrl ?? null})), [drops, now]);

  function nearMe() {
    setLocating(true);
    whereAmI()
      .then((p) => {
        setMe(p);
        setNearOnly(true);
        setProblem(null);
        setFly({lat: p.lat, lng: p.lng, zoom: 11.5, key: Date.now()});
      })
      .catch(() => setProblem("Your location couldn't be read. Allow location for this site to see drops near you."))
      .finally(() => setLocating(false));
  }

  function pick(id: string) {
    setSelected(id);
    const d = drops?.find((x) => x.id === id);
    if (d) setFly({lat: d.lat, lng: d.lng, key: Date.now()});
    document.getElementById(`drop-${id}`)?.scrollIntoView({behavior: "smooth", block: "nearest"});
  }

  function onSleigh(v: {sleigh: SleighSpawn | null; here: {lat: number; lng: number} | null}) {
    setWalker(v.here);
    if (v.sleigh !== null && v.sleigh.id !== sleigh?.id) setFly({lat: v.sleigh.lat, lng: v.sleigh.lng, zoom: 15, key: Date.now()});
    setSleigh(v.sleigh);
  }

  return (
    <div className="space-y-6">
      <section className="space-y-3">
        <h2 className="flex items-center gap-2 font-display text-2xl font-bold">
          <span className="juice-live-dot" aria-hidden /> Live drops
        </h2>
        {problem ? <Notice tone="error">{problem}</Notice> : null}
        {drops === null && problem === null ? <p className="text-frost/70">Loading drops…</p> : null}
        {drops !== null && list.length === 0 ? (
          <Notice>{nearOnly ? "No drops within 25 km right now. Try the whole world, or check back soon." : "No drops are live right now. New ones appear here as soon as the team sets them up."}</Notice>
        ) : null}
        <ul className="grid gap-3 sm:grid-cols-2">
          {list.map(({d, m}) => {
            const phase = dropPhase(d, now);
            return (
              <li key={d.id} id={`drop-${d.id}`}>
                <button
                  type="button"
                  onClick={() => pick(d.id)}
                  className={`w-full rounded-2xl bg-pine/80 p-4 text-left ring-1 transition hover:ring-gold ${selected === d.id ? "ring-2 ring-gold" : "ring-white/10"}`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <span className="flex items-center gap-3">
                      {d.imageUrl ? <img src={d.imageUrl} alt="" className="h-10 w-10 shrink-0 rounded-full object-cover ring-2 ring-gold" /> : null}
                      <h3 className="text-lg font-semibold">{d.title}</h3>
                    </span>
                    <Badge tone={phase === "open" ? "red" : phase === "closing" || phase === "upcoming" ? "gold" : "grey"}>{PHASE_TEXT[phase]}</Badge>
                  </div>
                  <p className="mt-1 font-display text-xl text-gold">{prizeText(d, tokens)} each</p>
                  <p className="mt-1 text-sm text-frost/75">
                    {d.claimsLeft} of {d.claimLimit} left · {phase === "upcoming" ? `opens ${localTime(d.opensAt)}` : `ends in ${timeLeftText(d.expiresAt - now)}`}
                    {m !== null ? ` · ${distanceText(m)} away` : ""}
                  </p>
                  <p className="mt-1 text-xs text-frost/60">{d.type === "location_code" ? "Needs the code at the spot" : "Claim by being there"} · within {distanceText(d.radiusM)}</p>
                </button>
                {selected === d.id ? (
                  <Link href={`/d/${d.id}`} className="mt-2 block rounded-xl bg-cranberry px-4 py-3 text-center font-semibold hover:bg-cranberry-dark">
                    Open this drop
                  </Link>
                ) : null}
              </li>
            );
          })}
        </ul>
      </section>
      <section className="space-y-3">
        <h2 className="font-display text-2xl font-bold">📍 Drops near me</h2>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Button tone="gold" onClick={nearMe} busy={locating} className="sm:w-48">
            Drops near me
          </Button>
          <Button tone="ghost" onClick={() => (setNearOnly(false), setFly({lat: 30, lng: 10, zoom: 1.6, key: Date.now()}))} className="sm:w-48">
            Whole world
          </Button>
        </div>
      </section>
      <section id="drops-map" className="space-y-3">
        <h2 className="font-display text-2xl font-bold">🗺️ Map</h2>
        <DropsMap points={points} selected={selected} onSelect={pick} user={walker ?? me} fly={fly} sleigh={sleighPin} />
      </section>
      <section id="sleigh" className="scroll-mt-4 space-y-3">
        <SleighFinder onChange={onSleigh} />
      </section>
    </div>
  );
}
