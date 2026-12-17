"use client";

import Link from "next/link";
import {useEffect, useRef, useState, type CSSProperties} from "react";
import {displayAmount, getJson, type TokenInfo} from "@/components/drops/client";
import {explorerTx} from "@/lib/public-config";
import type {LiveStats} from "@/drops/stats";

type Stats = LiveStats & {tokens: Record<string, TokenInfo>};

const REFRESH_MS = 15_000;
const SOL_MINTS = new Set(["11111111111111111111111111111111", "So11111111111111111111111111111111111111112"]);

const calm = () => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** A number that counts up to its new value, and does a little hop when it grows. */
function CountUp({value}: {value: number}) {
  const [shown, setShown] = useState(0);
  const [hop, setHop] = useState(0);
  const from = useRef(0);
  useEffect(() => {
    const start = from.current;
    if (start === value) return;
    if (value > start && start > 0) setHop((h) => h + 1);
    if (calm()) {
      from.current = value;
      setShown(value);
      return;
    }
    const t0 = performance.now();
    const ms = Math.min(1_400, 400 + Math.abs(value - start) * 40);
    let raf = 0;
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / ms);
      const v = Math.round(start + (value - start) * (1 - (1 - k) ** 3));
      from.current = v;
      setShown(v);
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value]);
  return (
    <span key={hop} className={hop > 0 ? "juice-bump inline-block" : "inline-block"}>
      {shown.toLocaleString("en-US")}
    </span>
  );
}

/** A burst of festive bits from the middle of its parent. */
function Burst({id}: {id: number}) {
  if (id === 0) return null;
  const bits = ["✦", "❄", "★", "✶", "❅", "✦", "★", "❄", "✶", "✦"];
  return (
    <span key={id} aria-hidden className="pointer-events-none absolute inset-0 overflow-visible">
      {bits.map((b, i) => {
        const angle = (i / bits.length) * Math.PI * 2;
        const dist = 50 + (i % 3) * 22;
        const style = {"--dx": `${Math.cos(angle) * dist}px`, "--dy": `${Math.sin(angle) * dist}px`, animationDelay: `${i * 15}ms`} as CSSProperties;
        return (
          <span key={i} className={`juice-burst absolute top-1/2 left-1/2 text-sm ${i % 2 ? "text-gold" : "text-snow"}`} style={style}>
            {b}
          </span>
        );
      })}
    </span>
  );
}

function ago(at: number, now: number): string {
  const s = Math.max(0, now - at);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86_400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86_400)} d ago`;
}

function prize(mint: string, amount: string, nft: boolean, tokens: Record<string, TokenInfo>): {text: string; image: string | null; badge: string} {
  if (nft) return {text: "a collectible NFT", image: null, badge: "🖼️"};
  const t = tokens[mint];
  const sol = SOL_MINTS.has(mint);
  if (t) return {text: `${displayAmount(amount, t)} ${t.symbol ?? "tokens"}`, image: t.imageUrl ?? null, badge: sol ? "◎" : Array.from(t.symbol ?? "?")[0]!};
  if (sol) return {text: `${displayAmount(amount, {decimals: 9, uiMultiplier: 1})} SOL`, image: null, badge: "◎"};
  return {text: "a token prize", image: null, badge: "🪙"};
}

function TokenDot({image, badge}: {image: string | null; badge: string}) {
  if (image) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={image} alt="" className="h-7 w-7 shrink-0 rounded-full bg-white/10 object-cover ring-1 ring-white/20" />;
  }
  return <span aria-hidden className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-gold/20 text-sm font-bold text-gold ring-1 ring-gold/40">{badge}</span>;
}

function Tile({label, value, icon, burst}: {label: string; value: number; icon: string; burst?: number}) {
  return (
    <div className="juice-lift relative rounded-2xl bg-pine/80 p-4 text-center ring-1 ring-white/10 backdrop-blur">
      <Burst id={burst ?? 0} />
      <p aria-hidden className="text-2xl">{icon}</p>
      <p className="mt-1 font-display text-3xl font-bold text-gold sm:text-4xl">
        <CountUp value={value} />
      </p>
      <p className="mt-0.5 text-xs font-semibold tracking-wider text-frost/70 uppercase">{label}</p>
    </div>
  );
}

/** The home page's live board: totals, live drops by city, the latest claims and prizes paid. */
export function LiveBoard() {
  const [stats, setStats] = useState<Stats | null>(null);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const [burst, setBurst] = useState(0);
  const seen = useRef<Set<string> | null>(null);

  useEffect(() => {
    let stop = false;
    const load = () =>
      getJson<Stats>("/api/stats")
        .then((s) => {
          if (stop) return;
          const ids = new Set(s.recent.map((r) => r.id));
          if (seen.current !== null) {
            const added = s.recent.filter((r) => !seen.current!.has(r.id)).map((r) => r.id);
            if (added.length > 0) {
              setFresh(new Set(added));
              setBurst((b) => b + 1);
            }
          }
          seen.current = ids;
          setStats(s);
          setFailed(false);
        })
        .catch(() => !stop && setFailed(true));
    void load();
    const t = setInterval(() => {
      setNow(Math.floor(Date.now() / 1000));
      if (document.visibilityState === "visible") void load();
    }, REFRESH_MS);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, []);

  if (stats === null) {
    return (
      <section aria-busy className="grid gap-3 sm:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="juice-shimmer-bg h-28 rounded-2xl ring-1 ring-white/10" />
        ))}
        {failed ? <p className="text-sm text-frost/60 sm:col-span-4">The live board can&apos;t load right now. The drops map still works.</p> : null}
      </section>
    );
  }

  const maxCity = Math.max(1, ...stats.cities.map((c) => c.liveDrops));

  return (
    <section aria-labelledby="live-heading" className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h2 id="live-heading" className="flex items-center gap-2 font-display text-2xl font-bold sm:text-3xl">
          <span className="juice-live-dot" aria-hidden /> Live right now
        </h2>
        <p className="text-xs text-frost/60">Updates every few seconds</p>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Tile label="Live drops" value={stats.totals.liveDrops} icon="🎁" />
        <Tile label="Cities" value={stats.totals.cities} icon="🏙️" />
        <Tile label="Prizes claimed" value={stats.totals.claims} icon="✨" burst={burst} />
        <Tile label="Holders rewarded" value={stats.totals.claimers} icon="🎅" />
      </div>

      <div className="grid gap-4 lg:grid-cols-5">
        <div className="rounded-2xl bg-pine/80 p-5 ring-1 ring-white/10 backdrop-blur lg:col-span-2">
          <h3 className="font-display text-xl font-bold">Drops by city</h3>
          {stats.cities.length === 0 ? (
            <p className="mt-3 text-sm text-frost/75">No drops are live this minute. New ones land often, so follow along on X to hear first.</p>
          ) : (
            <ol className="mt-3 space-y-2.5">
              {stats.cities.slice(0, 8).map((c, i) => (
                <li key={c.key} className="juice-pop" style={{animationDelay: `${i * 60}ms`}}>
                  <Link href={`/drops?at=${c.lat.toFixed(3)},${c.lng.toFixed(3)}`} className="group block rounded-xl p-2 -m-2 transition hover:bg-white/5">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="font-semibold group-hover:text-gold">
                        {i === 0 ? "🏆 " : ""}
                        {c.name}
                        {c.country && c.country !== c.name ? <span className="font-normal text-frost/55"> · {c.country}</span> : null}
                      </span>
                      <span className="shrink-0 text-sm text-frost/75">
                        {c.liveDrops} {c.liveDrops === 1 ? "drop" : "drops"}
                      </span>
                    </div>
                    <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-white/10">
                      <div className="juice-bar h-full rounded-full bg-gradient-to-r from-cranberry via-gold to-gold-soft" style={{width: `${Math.max(8, (c.liveDrops / maxCity) * 100)}%`}} />
                    </div>
                    <p className="mt-1 text-xs text-frost/55">{c.claimsLeft.toLocaleString("en-US")} claims left</p>
                  </Link>
                </li>
              ))}
            </ol>
          )}
        </div>

        <div className="rounded-2xl bg-pine/80 p-5 ring-1 ring-white/10 backdrop-blur lg:col-span-3">
          <h3 className="font-display text-xl font-bold">Just claimed</h3>
          {stats.recent.length === 0 ? (
            <p className="mt-3 text-sm text-frost/75">No claims yet. The first person to reach a drop gets their name in lights here.</p>
          ) : (
            <ul className="mt-3 divide-y divide-white/5">
              {stats.recent.slice(0, 8).map((r) => {
                const p = prize(r.mint, r.amount, r.nft, stats.tokens);
                const body = (
                  <>
                    <TokenDot image={r.sleigh ? null : p.image} badge={r.sleigh ? "🛷" : p.badge} />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm">
                        <span className="font-mono text-frost/80">{r.wallet}</span> won <span className="font-semibold text-gold">{p.text}</span>
                      </p>
                      <p className="truncate text-xs text-frost/55">
                        {r.sleigh ? "" : "📍 "}
                        {r.place}
                        {r.dropTitle ? ` · ${r.dropTitle}` : ""}
                      </p>
                    </div>
                    <span className="shrink-0 text-xs text-frost/55">{ago(r.at, now)}</span>
                  </>
                );
                return (
                  <li key={r.id} className={fresh.has(r.id) ? "juice-slide-in" : ""}>
                    {r.sig ? (
                      <a href={explorerTx(r.sig)} target="_blank" rel="noreferrer" title="See the payout on Solscan" className="flex items-center gap-3 rounded-lg py-2.5 transition hover:bg-white/5">
                        {body}
                      </a>
                    ) : (
                      <div className="flex items-center gap-3 py-2.5">{body}</div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>

      {stats.totals.prizes.length > 0 ? (
        <div className="rounded-2xl bg-pine/80 p-5 ring-1 ring-white/10 backdrop-blur">
          <h3 className="font-display text-xl font-bold">Prizes paid so far</h3>
          <ul className="mt-3 flex flex-wrap gap-2.5">
            {stats.totals.prizes.map((t) => {
              const p = prize(t.mint, t.amount, t.nft, stats.tokens);
              return (
                <li key={`${t.mint}-${t.nft}`} className="juice-lift flex items-center gap-2.5 rounded-full bg-white/5 py-1.5 pr-4 pl-1.5 ring-1 ring-white/15">
                  <TokenDot image={p.image} badge={p.badge} />
                  <span className="text-sm">
                    <span className="font-semibold text-gold">{t.nft ? `${t.claims} NFT${t.claims === 1 ? "" : "s"}` : p.text}</span>
                    <span className="text-frost/60"> · {t.claims.toLocaleString("en-US")} {t.claims === 1 ? "claim" : "claims"}</span>
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
