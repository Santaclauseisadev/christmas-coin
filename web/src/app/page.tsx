import Link from "next/link";
import {LiveBoard} from "@/components/home/live-board";
import {Card, LinkButton, Page} from "@/components/ui";
import {PUMP_URL, TOKEN_MINT, TOKEN_SYMBOL} from "@/lib/public-config";

const STEPS = [
  {i: "🗺️", t: "Find a drop", d: "Open the drops map. Each pin is a real place with a prize waiting, for a limited time and a limited number of people."},
  {i: "🚶", t: "Go there", d: "Claims only work on the spot: your phone's location must be inside the drop's circle. No code or ticket needed: being there is enough."},
  {i: "👛", t: "Claim with a Solana wallet", d: "Connect Phantom or Solflare, sign in (it costs nothing), and allow precise location. Every check runs on our server."},
  {i: "🎁", t: "It's on its way", d: "The prize is paid from the drop's on-chain vault to your wallet, usually within a few minutes. You don't need any SOL to claim."},
];

export default function Home() {
  return (
    <Page wide>
      <section className="relative py-10 text-center sm:py-16">
        <span aria-hidden className="juice-float pointer-events-none absolute top-6 left-2 hidden text-5xl sm:block">🎄</span>
        <span aria-hidden className="juice-float pointer-events-none absolute top-16 right-4 hidden text-4xl sm:block" style={{animationDelay: "1.5s"}}>🎁</span>
        <p className="text-sm font-semibold uppercase tracking-widest text-gold">Season&apos;s giveaways on Solana</p>
        <h1 className="mx-auto mt-3 max-w-3xl font-display text-4xl font-bold leading-tight sm:text-6xl">
          Christmas Coin turns trading fees into <span className="juice-shimmer">prize drops</span> at real places.
        </h1>
        <p className="mx-auto mt-5 max-w-2xl text-lg text-frost/85">
          Every trade of ${TOKEN_SYMBOL} earns creator fees. The team spends them on drops: SOL and tokens left at markets, squares and events for whoever turns up and claims.
        </p>
        <div className="mx-auto mt-8 flex max-w-2xl flex-col gap-3 sm:flex-row sm:justify-center">
          <LinkButton href="/drops" className="juice-glow">Open the drops →</LinkButton>
          {PUMP_URL ? (
            <a href={PUMP_URL} target="_blank" rel="noreferrer" className="inline-flex min-h-12 items-center justify-center rounded-xl bg-gold px-5 py-3 font-semibold text-pine-deep transition hover:-translate-y-0.5 hover:bg-gold-soft active:scale-[0.97]">
              ${TOKEN_SYMBOL} on pump.fun
            </a>
          ) : null}
          <a href="https://x.com/Christmas_xyz" target="_blank" rel="noreferrer" className="inline-flex min-h-12 items-center justify-center rounded-xl px-5 py-3 font-semibold text-frost ring-1 ring-white/25 transition hover:-translate-y-0.5 hover:ring-gold active:scale-[0.97]">
            Follow @Christmas_xyz
          </a>
        </div>
        {TOKEN_MINT ? (
          <p className="mt-4 break-all text-xs text-frost/60">
            Mint: <code>{TOKEN_MINT}</code>
          </p>
        ) : null}
      </section>

      <LiveBoard />

      <h2 className="mt-14 mb-4 text-center font-display text-3xl font-bold">How it works</h2>
      <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {STEPS.map((s, i) => (
          <Card key={s.t} className="juice-lift">
            <p className="flex items-center justify-between font-display text-3xl font-bold text-gold">
              <span>{i + 1}</span>
              <span aria-hidden className="text-3xl">{s.i}</span>
            </p>
            <h2 className="mt-2 text-lg font-semibold">{s.t}</h2>
            <p className="mt-1 text-sm text-frost/80">{s.d}</p>
          </Card>
        ))}
      </section>

      <section className="juice-lift mt-10 overflow-hidden rounded-2xl bg-gradient-to-br from-cranberry/80 via-cranberry-dark/80 to-pine p-6 ring-1 ring-gold/40 sm:p-8">
        <div className="flex flex-col items-start gap-5 sm:flex-row sm:items-center">
          <span aria-hidden className="juice-float text-6xl">🛷</span>
          <div className="flex-1">
            <h2 className="font-display text-2xl font-bold sm:text-3xl">Sleigh drops: one just for you</h2>
            <p className="mt-2 text-frost/90">
              No drop nearby? Ask for a sleigh drop and one lands at a park or square 200 m to 1 km from you. Walk there within 30 minutes to claim it. One a day for holders with a verified X account, while the day&apos;s pot lasts.
            </p>
          </div>
          <LinkButton href="/drops#sleigh" tone="gold">Find my sleigh</LinkButton>
        </div>
      </section>

      <section className="mt-10 grid gap-4 md:grid-cols-2">
        <Card className="juice-lift">
          <h2 className="font-display text-2xl font-bold">🛡️ Fair by design</h2>
          <ul className="mt-3 list-disc space-y-1.5 pl-5 text-sm text-frost/85">
            <li>One claim per person per drop, and a daily limit across drops.</li>
            <li>Location is checked three times, against the network you&apos;re on. VPNs and proxies are refused.</li>
            <li>Prizes sit in an on-chain vault from the moment a drop goes live; anything unclaimed goes back to the team for the next drop.</li>
          </ul>
        </Card>
        <Card className="juice-lift">
          <h2 className="font-display text-2xl font-bold">🎄 For holders</h2>
          <p className="mt-3 text-sm text-frost/85">
            Drops are for Christmas Coin holders: each drop sets a minimum balance your wallet must hold. There&apos;s no fee to claim; you need that wallet and to be at the place while the drop is open.
          </p>
          <p className="mt-3 text-sm text-frost/85">Prizes are promotional and not guaranteed. Drops may not be available everywhere.</p>
          <p className="mt-3 text-sm text-frost/85">
            Read how we handle <Link href="/privacy" className="text-gold underline">location data</Link> and the <Link href="/terms" className="text-gold underline">terms</Link>.
          </p>
        </Card>
      </section>

      <p className="mx-auto mt-10 max-w-3xl rounded-xl bg-white/5 p-4 text-center text-sm text-frost/75 ring-1 ring-white/10">
        Not an investment. ${TOKEN_SYMBOL} is a meme coin and promises no return. Never spend more than you can afford to lose, and nothing here is financial advice.
      </p>
    </Page>
  );
}
