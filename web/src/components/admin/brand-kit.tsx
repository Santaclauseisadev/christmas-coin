"use client";

import {useMemo, useState} from "react";
import {Button, Card} from "@/components/ui";
import {CLUSTER, TOKEN_MINT, TOKEN_SYMBOL} from "@/lib/public-config";

/** The team's brand files (in /public/brand) and the launch post for X. */

const ASSETS = [
  {file: "christmas-coin-logo.svg", label: "Logo (SVG)", note: "Scales to any size"},
  {file: "christmas-coin-logo-1024.png", label: "Logo 1024 × 1024", note: "Listings, pump.fun picture"},
  {file: "christmas-coin-logo-512.png", label: "Logo 512 × 512", note: "Token metadata, chats"},
  {file: "christmas-coin-x-avatar-400.png", label: "X profile picture", note: "400 × 400, square edges for X's circle"},
  {file: "christmas-coin-x-header-1500x500.png", label: "X header", note: "1500 × 500"},
  {file: "christmas-coin-share-1200x630.png", label: "Share image", note: "1200 × 630, link previews and posts"},
];

const COLOURS = [
  {name: "Pine deep", hex: "#08241b"},
  {name: "Pine", hex: "#0f3d2e"},
  {name: "Pine soft", hex: "#1d5a44"},
  {name: "Cranberry", hex: "#b3123f"},
  {name: "Gold", hex: "#d9a93a"},
  {name: "Gold soft", hex: "#f3dc9b"},
  {name: "Snow", hex: "#f8faf7"},
  {name: "Frost", hex: "#dfe9e3"},
];

const SITE = "christmascoin.app";

/** On mainnet the real contract address; before that a placeholder, never the devnet test mint. */
const caLine = () => (CLUSTER === "mainnet-beta" && TOKEN_MINT ? `CA: ${TOKEN_MINT}` : "CA: [contract address]");

function drafts(): {name: string; text: string}[] {
  const t = `$${TOKEN_SYMBOL}`;
  return [
    {
      name: "Launch",
      text: `🎄 Christmas Coin ${t} is live.\n\nEvery trade pays a creator fee. Every fee becomes a prize hidden at a real place on the map: SOL, ${t} and more.\n\nHold, walk there, claim. 🛷\n\n${caLine()}\n${SITE}`,
    },
    {
      name: "Short",
      text: `${t} is live 🎄\n\nTrading fees → prize drops at real places. Hold $20 of ${t}, find a pin, walk there, claim.\n\n${caLine()}\n${SITE}`,
    },
    {
      name: "Sleigh drops",
      text: `🛷 Sleigh drops are here.\n\nTap "find a sleigh drop near me" and a prize lands 200 m to 1 km from you. You have 30 minutes to walk there.\n\nOne a day for ${t} holders.\n\n${SITE}`,
    },
  ];
}

/** How X counts a post: any link counts as 23 characters, emoji as 2. */
export function xLength(text: string): number {
  const linked = text.replace(/\bhttps?:\/\/\S+|\b[a-z0-9-]+\.(?:app|com|fun|io|xyz)\b\S*/gi, "x".repeat(23));
  let n = 0;
  for (const ch of linked) n += (ch.codePointAt(0) ?? 0) > 0x2fff ? 2 : 1;
  return n;
}

function copy(text: string, done: () => void) {
  void navigator.clipboard?.writeText(text).then(done, () => undefined);
}

export function BrandKit() {
  const [copied, setCopied] = useState<string | null>(null);
  const flash = (k: string) => {
    setCopied(k);
    setTimeout(() => setCopied((c) => (c === k ? null : c)), 1500);
  };
  return (
    <Card className="space-y-4">
      <div>
        <h3 className="text-lg font-semibold">🎨 Brand kit</h3>
        <p className="text-sm text-frost/80">Logo and images for X, pump.fun, listings and posts. Tap a file to download it.</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {ASSETS.map((a) => (
          <a key={a.file} href={`/brand/${a.file}`} download className="juice-lift group block overflow-hidden rounded-xl bg-pine-deep/60 ring-1 ring-white/10 hover:ring-gold/60">
            <div className="flex h-28 items-center justify-center bg-[repeating-conic-gradient(#ffffff08_0_25%,transparent_0_50%)] bg-[length:16px_16px] p-2">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={`/brand/${a.file}`} alt={a.label} className="max-h-full max-w-full object-contain" />
            </div>
            <div className="p-2.5">
              <p className="font-semibold text-snow group-hover:text-gold">⬇ {a.label}</p>
              <p className="text-xs text-frost/65">{a.note}</p>
            </div>
          </a>
        ))}
      </div>
      <div>
        <p className="mb-2 text-sm font-semibold">Colours (tap to copy)</p>
        <div className="flex flex-wrap gap-2">
          {COLOURS.map((c) => (
            <button
              key={c.hex}
              type="button"
              onClick={() => copy(c.hex, () => flash(c.hex))}
              className="flex items-center gap-2 rounded-full bg-white/5 py-1 pr-3 pl-1 text-xs ring-1 ring-white/15 transition hover:ring-gold active:scale-95"
            >
              <span className="h-6 w-6 rounded-full ring-1 ring-white/30" style={{background: c.hex}} />
              <span>{c.name}</span>
              <span className="font-mono text-frost/70">{copied === c.hex ? "copied" : c.hex}</span>
            </button>
          ))}
        </div>
        <p className="mt-2 text-xs text-frost/60">Headlines: Georgia (bold). Body: the system sans-serif. Name: Christmas Coin, ticker ${TOKEN_SYMBOL}, X @Christmas_xyz.</p>
      </div>
    </Card>
  );
}

export function LaunchTweet() {
  const options = useMemo(drafts, []);
  const [pick, setPick] = useState(0);
  const [text, setText] = useState(options[0]!.text);
  const [copied, setCopied] = useState(false);
  const n = xLength(text);
  const placeholder = text.includes("[contract address]");
  return (
    <Card className="space-y-3">
      <div>
        <h3 className="text-lg font-semibold">📣 Launch post for X</h3>
        <p className="text-sm text-frost/80">Pick a draft, edit it, then post it from @Christmas_xyz. Attach the share image from the brand kit.</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {options.map((o, i) => (
          <button
            key={o.name}
            type="button"
            onClick={() => {
              setPick(i);
              setText(o.text);
            }}
            className={`rounded-full px-3 py-1 text-sm ring-1 transition active:scale-95 ${pick === i ? "bg-gold text-ink ring-gold" : "bg-white/5 ring-white/20 hover:ring-gold"}`}
          >
            {o.name}
          </button>
        ))}
      </div>
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={9}
        className="w-full rounded-xl bg-white/10 px-3 py-2.5 text-sm text-snow ring-1 ring-white/20 outline-none focus:ring-gold"
      />
      <p className={`text-xs ${n > 280 ? "text-cranberry" : "text-frost/65"}`}>
        {n} / 280 characters{n > 280 ? ": too long for one post" : ""}
      </p>
      {placeholder ? <p className="text-xs text-gold-soft">Replace [contract address] with the real one after the pump.fun launch. On mainnet it fills in by itself.</p> : null}
      <div className="grid gap-2 sm:grid-cols-2">
        <Button
          tone="ghost"
          onClick={() =>
            copy(text, () => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            })
          }
        >
          {copied ? "Copied ✓" : "Copy text"}
        </Button>
        <a
          href={`https://x.com/intent/post?text=${encodeURIComponent(text)}`}
          target="_blank"
          rel="noreferrer"
          className="inline-flex min-h-12 items-center justify-center rounded-xl bg-snow px-4 font-semibold text-ink transition hover:bg-frost active:scale-[0.97]"
        >
          Open in X to post
        </a>
      </div>
    </Card>
  );
}
